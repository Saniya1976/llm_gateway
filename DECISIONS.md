# Architecture & Engineering Decisions

## 1. What I Built

I built a minimal TypeScript + Fastify + PostgreSQL LLM gateway in front of OpenRouter. Virtual gateway keys (`gw_...`) are hashed with SHA-256 and stored in PostgreSQL, where per-key request-count budgets are enforced atomically. Every request is logged to `usage_logs`, and provider failures follow a deterministic fallback chain: primary → retry once → fallback model → `503`.

---

## 2. Request Lifecycle

```text
Client
  │  POST /v1/chat/completions
  │  Authorization: Bearer gw_<key>
  ▼
Auth (SHA-256 hash → lookup api_keys)
  │  invalid → 401 {"error":"invalid_key"}
  ▼
Atomic Budget Reservation
  │  UPDATE api_keys SET used_requests = used_requests + 1
  │  WHERE key_hash = $1 AND used_requests < budget_requests
  │  RETURNING id, used_requests, budget_requests
  │  0 rows → 429 {"error":"budget_exceeded"}
  ▼
Provider Call (OpenRouter)
  │  1. PRIMARY_MODEL (15s timeout)
  │  2. Retry PRIMARY_MODEL once on 429/5xx/timeout (10s timeout)
  │     (skip retry on 400/404 model_missing → go straight to fallback)
  │  3. FALLBACK_MODEL (15s timeout)
  │  all fail → 503 {"error":"provider_unavailable"}
  ▼
Insert usage_logs row (success / fallback / error)
  ▼
Return response to Client
```

---

## 3. Key Decisions

| Decision | Options Considered | Picked | Tradeoff |
|---|---|---|---|
| **Runtime & Framework** | Node/TypeScript/Fastify vs. Python/FastAPI | Node/TS/Fastify | Matches RentOk's Node/TS/Postgres stack; less typing overhead for a single-file gateway. |
| **Budgeting Model** | Request-count budget vs. token/cost budget | Request-count budget | Exact, atomic, zero estimation; hides per-request token cost variance. |
| **Concurrency Control** | Atomic `UPDATE ... WHERE` vs. `SELECT`-then-`UPDATE` | Atomic `UPDATE ... WHERE` | Eliminates TOCTOU race conditions without an application mutex. |
| **Response Mode** | Non-streaming vs. SSE streaming | Non-streaming | SSE mid-stream failure rollback and partial token accounting is a rabbit hole for a weekend. |
| **Resilience** | Simple retry + fallback vs. circuit breaker | Simple retry + fallback | Avoids state-machine complexity (open/half-open/closed, cooldowns, probes) for a single caller. |

---

## 4. First Principles: Why Enforce at the Gateway

Callers cannot be trusted with spend. Without centralized enforcement, a budget is just a suggestion. The gateway is the only chokepoint between callers and the upstream provider, and virtual keys (`gw_...`) decouple caller identity from the upstream `OPENROUTER_API_KEY` so credentials are never exposed to clients.

---

## 5. Concurrency

Budget enforcement uses a single atomic PostgreSQL `UPDATE` with `WHERE used_requests < budget_requests RETURNING`:

- No application mutex.
- No `SELECT`-then-`UPDATE` race.
- Handled by PostgreSQL's row-level lock, which serializes concurrent updates on the same `api_keys` row and re-evaluates the `WHERE` predicate after acquiring the lock.

Real concurrency test output (firing two parallel requests with 1 slot remaining):

```text
req2: 429
req1: 200
{"model":"nvidia/nemotron-3.5-super-vl:free", ... "usage":{"prompt_tokens":17,"completion_tokens":53,"total_tokens":70}}
{"error":"budget_exceeded","used":6,"budget":6}
```

---

## 6. Fallback Policy and Why

- **Policy:** `PRIMARY_MODEL` → retry once on `429` / `5xx` / timeout → `FALLBACK_MODEL` → `503` (`{"error":"provider_unavailable"}`).
- **Fast-fail on `400`/`404`:** If the primary call returns HTTP `400` or `404` (`model_missing` / bad request), the gateway skips retrying the same primary model and goes straight to `FALLBACK_MODEL` so free-tier quota is not burned on a dead slug.
- **Defaults:** `PRIMARY_MODEL=openrouter/free` and `FALLBACK_MODEL=liquid/lfm-3-1.7b:free`, both overridable via environment variables.
- **Real incident evidence:**
  - `deepseek/deepseek-chat:free` + `meta-llama/llama-3.3-70b-instruct:free` returned `model_missing` → gateway correctly returned `503` and logged `status='error'`.
  - `google/gemma-4-31b-it:free` + `z-ai/glm-5.3:free` returned upstream `Provider returned error` → same `503` + error log.
  - After switching to `openrouter/free`, the request succeeded via fallback with real tokens (`16` prompt / `82` completion).
- **Why no circuit breaker:** A circuit breaker adds state-machine complexity (open / half-open / closed, failure thresholds, cooldown timers, probe requests) that is not justified for a single caller on a free tier. One retry plus a fallback model is enough; `503` is honest when all upstream attempts fail.

---

## 7. What I Deliberately Did Not Build, and Why

- **Key management API:** Startup prints one default `gw_...` key once to logs; no CRUD endpoints for keys.
- **Streaming:** Non-streaming `POST /v1/chat/completions` only, keeping usage accounting and error handling straightforward.
- **Token/cost budgeting:** Replaced with request-count budgeting (see Section 8).
- **Circuit breaker:** Cut for simplicity (see Section 6).
- **Automated tests:** Deliberately cut to fit the weekend scope; named as a tradeoff, with manual verification captured in this document.
- **Frontend / UI:** Explicitly out of scope and not scored.

---

## 8. Least Confident Decision

**Request-count budget vs. token budget.**

- **For request count:** Exact, atomic in a single `UPDATE`, zero estimation, and trivial to demonstrate a deterministic `429` under concurrency.
- **Against request count:** Hides cost variance — a 10-token reply and a 4,000-token reply consume the same budget. In real testing, reasoning models burned `42`–`82` completion tokens on a one-word answer.
- **Conclusion:** Chose verifiability over cost fidelity for a weekend build; with more time, I would add token tracking as a secondary metric and build a hybrid budget.

---

## 9. Where It Breaks + One More Week

- **Where it breaks:**
  - Single upstream provider (OpenRouter).
  - No per-minute rate limiting.
  - No key revocation endpoint.
  - Write-only usage logs (no aggregation/summary endpoint).
  - Failed upstream calls still decrement the request budget.
- **With one more week:**
  - Add a secondary token cap.
  - Add per-minute rate limiting.
  - Add a key revocation endpoint.
  - Add usage summary aggregation.
  - Add a minimal automated test suite.
