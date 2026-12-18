import crypto from "crypto";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import pg from "pg";
import dotenv from "dotenv";

dotenv.config();
const { Pool } = pg;

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY ?? "";
const PRIMARY_MODEL = process.env.PRIMARY_MODEL || "openrouter/free";
const FALLBACK_MODEL = process.env.FALLBACK_MODEL || "liquid/lfm-3-1.7b:free";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const PROVIDER = "openrouter";

const BODY_LIMIT = 512 * 1024;
const MAX_MESSAGES = 32;
const MAX_CONTENT_CHARS = 32_000;
const MAX_TOKENS_CAP = 1024;
const USAGE_LOG_LIMIT = 100;
const ERROR_MESSAGE_LIMIT = 500;
const MAX_KEY_LENGTH = 256;
const REQUEST_TIMEOUT_MS = 60_000;

type ChatRole = "system" | "user" | "assistant";

type ChatMessage = {
  role: ChatRole;
  content: string;
};

type ForwardBody = {
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
};

type ValidationResult =
  | { ok: true; body: ForwardBody }
  | { ok: false; error: string };

type ReservedKey = {
  id: string;
  used_requests: number;
  budget_requests: number;
};

type ReserveResult =
  | { kind: "reserved"; key: ReservedKey }
  | { kind: "invalid" }
  | { kind: "exceeded"; used: number; budget: number };

type TokenUsage = {
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
};

type AttemptFailure = {
  ok: false;
  retriable: boolean;
  terminalAuth: boolean;
  modelMissing: boolean;
  message: string;
};

type AttemptSuccess = {
  ok: true;
  body: unknown;
  usage: TokenUsage;
};

type AttemptResult = AttemptSuccess | AttemptFailure;

type UsageQuery = {
  key?: string;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_hash TEXT UNIQUE NOT NULL,
  label TEXT,
  budget_requests INTEGER NOT NULL,
  used_requests INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS usage_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id UUID REFERENCES api_keys(id),
  model TEXT NOT NULL,
  provider TEXT NOT NULL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  total_tokens INTEGER,
  estimated_cost_usd NUMERIC(10,6),
  status TEXT NOT NULL,
  error_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS usage_logs_key_created_idx
  ON usage_logs (key_id, created_at DESC);
`;

function requireEnv(): void {
  if (!DATABASE_URL) {
    throw new Error("DATABASE_URL is required");
  }
  if (!OPENROUTER_API_KEY) {
    throw new Error("OPENROUTER_API_KEY is required");
  }
}

function listenPort(): number {
  const raw = process.env.PORT ?? "3000";
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return port;
}

function sslFor(databaseUrl: string): false | { rejectUnauthorized: false } {
  let host = "";
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    host = "";
  }
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host.endsWith(".railway.internal")
  ) {
    return false;
  }
  return { rejectUnauthorized: false };
}

function hashKey(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function safeErrorText(err: unknown): string {
  if (!(err instanceof Error)) {
    return "unknown error";
  }
  if (/postgres(ql)?:\/\//i.test(err.message) || err.message.includes("OPENROUTER")) {
    return err.name;
  }
  return err.message.slice(0, 300);
}

function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/gw_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/sk-or-[A-Za-z0-9_-]+/g, "[redacted]")
    .slice(0, ERROR_MESSAGE_LIMIT);
}

function bearerToken(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  const token = match?.[1];
  if (!token || token.length > MAX_KEY_LENGTH) {
    return null;
  }
  return token;
}

function integerOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.trunc(value);
}

function hasProviderError(body: unknown): boolean {
  return Boolean(
    body &&
    typeof body === "object" &&
    "error" in body &&
    (body as { error?: unknown }).error,
  );
}

function providerErrorStatus(body: unknown): number | null {
  if (!body || typeof body !== "object" || !("error" in body)) {
    return null;
  }
  const error = (body as { error?: unknown }).error;
  if (!error || typeof error !== "object" || !("code" in error)) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" ? code : null;
}

function extractProviderMessage(body: unknown): string | null {
  if (!body || typeof body !== "object" || !("error" in body)) {
    return null;
  }
  const error = (body as { error?: unknown }).error;
  if (typeof error === "string") {
    return error;
  }
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return null;
}

function extractUsage(body: unknown): TokenUsage {
  const empty: TokenUsage = {
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
  };
  if (!body || typeof body !== "object" || !("usage" in body)) {
    return empty;
  }
  const usage = (body as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") {
    return empty;
  }
  const record = usage as Record<string, unknown>;
  return {
    prompt_tokens: integerOrNull(record.prompt_tokens),
    completion_tokens: integerOrNull(record.completion_tokens),
    total_tokens: integerOrNull(record.total_tokens),
  };
}

function validateChatBody(input: unknown): ValidationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "invalid_body" };
  }
  const body = input as Record<string, unknown>;
  if (body.stream !== undefined && body.stream !== false) {
    return { ok: false, error: "streaming_not_supported" };
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > MAX_MESSAGES) {
    return { ok: false, error: "invalid_messages" };
  }

  const messages: ChatMessage[] = [];
  let totalChars = 0;
  for (const item of body.messages) {
    if (!item || typeof item !== "object") {
      return { ok: false, error: "invalid_messages" };
    }
    const message = item as Record<string, unknown>;
    if (message.role !== "system" && message.role !== "user" && message.role !== "assistant") {
      return { ok: false, error: "invalid_messages" };
    }
    if (typeof message.content !== "string" || message.content.length === 0) {
      return { ok: false, error: "invalid_messages" };
    }
    totalChars += message.content.length;
    if (totalChars > MAX_CONTENT_CHARS) {
      return { ok: false, error: "invalid_messages" };
    }
    messages.push({ role: message.role, content: message.content });
  }

  const forward: ForwardBody = { messages };
  if (body.temperature !== undefined) {
    if (
      typeof body.temperature !== "number" ||
      !Number.isFinite(body.temperature) ||
      body.temperature < 0 ||
      body.temperature > 2
    ) {
      return { ok: false, error: "invalid_temperature" };
    }
    forward.temperature = body.temperature;
  }
  if (body.max_tokens !== undefined) {
    if (
      typeof body.max_tokens !== "number" ||
      !Number.isInteger(body.max_tokens) ||
      body.max_tokens < 1 ||
      body.max_tokens > MAX_TOKENS_CAP
    ) {
      return { ok: false, error: "invalid_max_tokens" };
    }
    forward.max_tokens = body.max_tokens;
  }
  if (body.top_p !== undefined) {
    if (
      typeof body.top_p !== "number" ||
      !Number.isFinite(body.top_p) ||
      body.top_p < 0 ||
      body.top_p > 1
    ) {
      return { ok: false, error: "invalid_top_p" };
    }
    forward.top_p = body.top_p;
  }
  return { ok: true, body: forward };
}

async function initSchema(pool: pg.Pool): Promise<void> {
  try {
    await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
  } catch {
    console.warn("pgcrypto extension not created; continuing with core gen_random_uuid()");
  }
  await pool.query(SCHEMA_SQL);
}

async function seedDefaultKey(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(847291)");
    const count = await client.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM api_keys");
    if (count.rows[0]?.n === "0") {
      const rawKey = `gw_${crypto.randomBytes(32).toString("hex")}`;
      await client.query(
        `INSERT INTO api_keys (key_hash, label, budget_requests)
         VALUES ($1, $2, $3)`,
        [hashKey(rawKey), "default", 100],
      );
      await client.query("COMMIT");
      console.log(`DEFAULT_GATEWAY_KEY=${rawKey}`);
      return;
    }
    await client.query("COMMIT");
    console.log("default key already present, not printing");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection is already unusable; the original error is the one to surface.
    }
    throw err;
  } finally {
    client.release();
  }
}

async function reserveBudget(pool: pg.Pool, keyHash: string): Promise<ReserveResult> {
  // Single-statement conditional UPDATE. PostgreSQL locks the row, so two
  // concurrent requests cannot both increment the last remaining slot.
  const updated = await pool.query<ReservedKey>(
    `UPDATE api_keys
     SET used_requests = used_requests + 1
     WHERE key_hash = $1 AND used_requests < budget_requests
     RETURNING id, used_requests, budget_requests`,
    [keyHash],
  );
  const reserved = updated.rows[0];
  if (reserved) {
    return {
      kind: "reserved",
      key: {
        id: reserved.id,
        used_requests: Number(reserved.used_requests),
        budget_requests: Number(reserved.budget_requests),
      },
    };
  }

  const existing = await pool.query<{ used_requests: number; budget_requests: number }>(
    `SELECT used_requests, budget_requests
     FROM api_keys
     WHERE key_hash = $1`,
    [keyHash],
  );
  const row = existing.rows[0];
  if (!row) {
    return { kind: "invalid" };
  }
  return {
    kind: "exceeded",
    used: Number(row.used_requests),
    budget: Number(row.budget_requests),
  };
}

async function insertUsageLog(
  pool: pg.Pool,
  entry: {
    keyId: string;
    model: string;
    usage: TokenUsage;
    status: "success" | "fallback" | "error";
    errorMessage: string | null;
  },
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO usage_logs (
         key_id, model, provider, prompt_tokens, completion_tokens, total_tokens,
         estimated_cost_usd, status, error_message
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        entry.keyId,
        entry.model,
        PROVIDER,
        entry.usage.prompt_tokens,
        entry.usage.completion_tokens,
        entry.usage.total_tokens,
        0,
        entry.status,
        entry.errorMessage ? sanitizeErrorMessage(entry.errorMessage) : null,
      ],
    );
  } catch (err) {
    console.error(`usage log insert failed: ${safeErrorText(err)}`);
  }
}

function referer(): string {
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN;
  if (domain && /^[a-zA-Z0-9.-]+$/.test(domain)) {
    return `https://${domain}`;
  }
  return "https://rentok-llm-gateway.local";
}

async function callOpenRouter(
  model: string,
  payload: ForwardBody,
  timeoutMs: number,
  clientSignal: AbortSignal,
): Promise<AttemptResult> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([clientSignal, timeout]);
  let response: Response;
  try {
    response = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": referer(),
        "X-OpenRouter-Title": "RentOk LLM Gateway",
      },
      body: JSON.stringify({
        model,
        messages: payload.messages,
        ...(payload.temperature !== undefined ? { temperature: payload.temperature } : {}),
        ...(payload.max_tokens !== undefined ? { max_tokens: payload.max_tokens } : {}),
        ...(payload.top_p !== undefined ? { top_p: payload.top_p } : {}),
      }),
      signal: combined,
    });
  } catch (err) {
    if (clientSignal.aborted) {
      return {
        ok: false,
        retriable: false,
        terminalAuth: false,
        modelMissing: false,
        message: "client_disconnected",
      };
    }
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      retriable: true,
      terminalAuth: false,
      modelMissing: false,
      message: timedOut ? "timeout" : "network_error",
    };
  }

  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    if (clientSignal.aborted) {
      return {
        ok: false,
        retriable: false,
        terminalAuth: false,
        modelMissing: false,
        message: "client_disconnected",
      };
    }
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      retriable: true,
      terminalAuth: false,
      modelMissing: false,
      message: timedOut ? "timeout" : "network_error",
    };
  }

  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }

  if (response.ok && parsed !== null && !hasProviderError(parsed)) {
    return { ok: true, body: parsed, usage: extractUsage(parsed) };
  }

  const status = response.ok ? (providerErrorStatus(parsed) ?? 502) : response.status;
  const bodySnippet = text ? text.slice(0, 300) : "";
  const message = bodySnippet ? `http_${status}: ${bodySnippet}` : `http_${status}`;
  if (status === 400 || status === 404) {
    return { ok: false, retriable: false, terminalAuth: false, modelMissing: true, message };
  }
  if (status === 401 || status === 402 || status === 403) {
    return { ok: false, retriable: false, terminalAuth: true, modelMissing: false, message };
  }
  const transient =
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504;
  return {
    ok: false,
    retriable: transient || (response.ok && hasProviderError(parsed)),
    terminalAuth: false,
    modelMissing: false,
    message,
  };
}

function emptyUsage(): TokenUsage {
  return { prompt_tokens: null, completion_tokens: null, total_tokens: null };
}

async function proxyChat(
  pool: pg.Pool,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const rawKey = bearerToken(request.headers.authorization);
  if (!rawKey) {
    await reply.code(401).send({ error: "invalid_key" });
    return;
  }

  const validated = validateChatBody(request.body);
  if (!validated.ok) {
    await reply.code(400).send({ error: validated.error });
    return;
  }

  let reserved: ReserveResult;
  try {
    reserved = await reserveBudget(pool, hashKey(rawKey));
  } catch (err) {
    request.log.error({ err: safeErrorText(err) }, "budget reservation failed");
    await reply.code(503).send({ error: "unavailable" });
    return;
  }
  if (reserved.kind === "invalid") {
    await reply.code(401).send({ error: "invalid_key" });
    return;
  }
  if (reserved.kind === "exceeded") {
    await reply.code(429).send({
      error: "budget_exceeded",
      used: reserved.used,
      budget: reserved.budget,
    });
    return;
  }

  const clientAbort = new AbortController();
  const onClose = (): void => {
    if (!reply.raw.writableFinished) {
      clientAbort.abort();
    }
  };
  reply.raw.on("close", onClose);

  const attempts: Array<{ model: string; timeoutMs: number; successStatus: "success" | "fallback" }> = [
    { model: PRIMARY_MODEL, timeoutMs: 15_000, successStatus: "success" },
    { model: PRIMARY_MODEL, timeoutMs: 10_000, successStatus: "fallback" },
    { model: FALLBACK_MODEL, timeoutMs: 15_000, successStatus: "fallback" },
  ];
  const notes: string[] = [];
  let lastModel = PRIMARY_MODEL;

  try {
    for (let index = 0; index < attempts.length; index += 1) {
      const attempt = attempts[index];
      if (!attempt) {
        continue;
      }
      if (clientAbort.signal.aborted) {
        notes.push("client_disconnected");
        await insertUsageLog(pool, {
          keyId: reserved.key.id,
          model: lastModel,
          usage: emptyUsage(),
          status: "error",
          errorMessage: notes.join("; "),
        });
        return;
      }
      // A 404 means this slug is gone. Repeating the same model only burns free-tier quota.
      if (index === 1 && notes.some((note) => note.startsWith(`${PRIMARY_MODEL}:`) && note.includes("model_missing"))) {
        continue;
      }

      lastModel = attempt.model;
      const result = await callOpenRouter(attempt.model, validated.body, attempt.timeoutMs, clientAbort.signal);
      if (result.ok) {
        await insertUsageLog(pool, {
          keyId: reserved.key.id,
          model: attempt.model,
          usage: result.usage,
          status: attempt.successStatus,
          errorMessage: notes.length > 0 ? notes.join("; ") : null,
        });
        if (!reply.sent) {
          await reply.send(result.body);
        }
        return;
      }

      if (result.message === "client_disconnected" || clientAbort.signal.aborted) {
        notes.push("client_disconnected");
        await insertUsageLog(pool, {
          keyId: reserved.key.id,
          model: attempt.model,
          usage: emptyUsage(),
          status: "error",
          errorMessage: notes.join("; "),
        });
        return;
      }

      const detail = result.modelMissing
        ? `model_missing:${sanitizeErrorMessage(result.message)}`
        : sanitizeErrorMessage(result.message);
      notes.push(`${attempt.model}:${detail}`);

      if (result.terminalAuth) {
        request.log.error("openrouter rejected the provider key or account");
        await insertUsageLog(pool, {
          keyId: reserved.key.id,
          model: attempt.model,
          usage: emptyUsage(),
          status: "error",
          errorMessage: notes.join("; "),
        });
        if (!reply.sent) {
          await reply.code(503).send({ error: "provider_unavailable" });
        }
        return;
      }

      if (result.modelMissing && attempt.model === PRIMARY_MODEL) {
        continue;
      }

      if (result.modelMissing) {
        await insertUsageLog(pool, {
          keyId: reserved.key.id,
          model: attempt.model,
          usage: emptyUsage(),
          status: "error",
          errorMessage: notes.join("; "),
        });
        if (!reply.sent) {
          await reply.code(503).send({ error: "provider_unavailable" });
        }
        return;
      }

      if (!result.retriable) {
        await insertUsageLog(pool, {
          keyId: reserved.key.id,
          model: attempt.model,
          usage: emptyUsage(),
          status: "error",
          errorMessage: notes.join("; "),
        });
        if (!reply.sent) {
          await reply.code(502).send({ error: "provider_rejected" });
        }
        return;
      }
    }

    await insertUsageLog(pool, {
      keyId: reserved.key.id,
      model: lastModel,
      usage: emptyUsage(),
      status: "error",
      errorMessage: notes.join("; ") || "provider_unavailable",
    });
    if (!reply.sent) {
      await reply.code(503).send({ error: "provider_unavailable" });
    }
  } catch (err) {
    request.log.error({ err: safeErrorText(err) }, "chat proxy failed");
    await insertUsageLog(pool, {
      keyId: reserved.key.id,
      model: lastModel,
      usage: emptyUsage(),
      status: "error",
      errorMessage: safeErrorText(err),
    });
    if (!reply.sent) {
      await reply.code(503).send({ error: "provider_unavailable" });
    }
  } finally {
    reply.raw.off("close", onClose);
  }
}

function buildApp(pool: pg.Pool) {
  const app = Fastify({
    bodyLimit: BODY_LIMIT,
    requestTimeout: REQUEST_TIMEOUT_MS,
    connectionTimeout: 10_000,
    keepAliveTimeout: 72_000,
    trustProxy: true,
    logger: {
      redact: ["req.headers.authorization", "req.query.key"],
      serializers: {
        req(request) {
          return {
            method: request.method,
            url: request.url.split("?")[0],
          };
        },
      },
    },
  });

  app.setErrorHandler((error: unknown, request, reply) => {
    request.log.error({ err: safeErrorText(error) }, "request failed");
    if (reply.sent) {
      return;
    }
    const status =
      typeof error === "object" &&
        error !== null &&
        "statusCode" in error &&
        typeof error.statusCode === "number"
        ? error.statusCode
        : 500;
    if (status === 413) {
      void reply.code(413).send({ error: "payload_too_large" });
      return;
    }
    if (status >= 400 && status < 500) {
      void reply.code(400).send({ error: "invalid_body" });
      return;
    }
    void reply.code(500).send({ error: "internal_error" });
  });

  app.get("/", async () => ({
    service: "rentok-llm-gateway",
    status: "ok",
    endpoints: ["/health", "/v1/chat/completions", "/usage"],
  }));

  app.get("/health", async () => ({ status: "ok" }));

  app.get<{ Querystring: UsageQuery }>("/usage", async (request, reply) => {
    const rawKey = request.query.key ?? "";
    if (!rawKey || rawKey.length > MAX_KEY_LENGTH) {
      return reply.code(401).send({ error: "invalid_key" });
    }
    try {
      const keyResult = await pool.query<{
        id: string;
        label: string | null;
        used_requests: number;
        budget_requests: number;
      }>(
        `SELECT id, label, used_requests, budget_requests
         FROM api_keys
         WHERE key_hash = $1`,
        [hashKey(rawKey)],
      );
      const key = keyResult.rows[0];
      if (!key) {
        return reply.code(401).send({ error: "invalid_key" });
      }
      const logs = await pool.query(
        `SELECT id, model, provider, prompt_tokens, completion_tokens, total_tokens,
                estimated_cost_usd, status, error_message, created_at
         FROM usage_logs
         WHERE key_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [key.id, USAGE_LOG_LIMIT],
      );
      return reply.send({
        key_id: key.id,
        label: key.label,
        used_requests: Number(key.used_requests),
        budget_requests: Number(key.budget_requests),
        logs: logs.rows.map((log) => ({
          id: log.id,
          model: log.model,
          provider: log.provider,
          prompt_tokens: log.prompt_tokens === null ? null : Number(log.prompt_tokens),
          completion_tokens: log.completion_tokens === null ? null : Number(log.completion_tokens),
          total_tokens: log.total_tokens === null ? null : Number(log.total_tokens),
          estimated_cost_usd: log.estimated_cost_usd === null ? null : Number(log.estimated_cost_usd),
          status: log.status,
          error_message: log.error_message,
          created_at: log.created_at,
        })),
      });
    } catch (err) {
      request.log.error({ err: safeErrorText(err) }, "usage lookup failed");
      return reply.code(503).send({ error: "unavailable" });
    }
  });

  app.post("/v1/chat/completions", async (request, reply) => {
    await proxyChat(pool, request, reply);
  });

  return app;
}

async function main(): Promise<void> {
  requireEnv();
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: sslFor(DATABASE_URL),
    max: 5,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });

  await initSchema(pool);
  await seedDefaultKey(pool);
  const app = buildApp(pool);

  let closing = false;
  const close = async (signal: string): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;
    console.log(`shutting down on ${signal}`);
    try {
      await app.close();
    } catch (err) {
      console.error(`server close failed: ${safeErrorText(err)}`);
    }
    try {
      await pool.end();
    } catch (err) {
      console.error(`pool close failed: ${safeErrorText(err)}`);
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => {
    void close("SIGTERM");
  });
  process.on("SIGINT", () => {
    void close("SIGINT");
  });
  await app.listen({ port: listenPort(), host: "0.0.0.0" });
}

main().catch((err: unknown) => {
  console.error(`startup failed: ${safeErrorText(err)}`);
  process.exit(1);
});
