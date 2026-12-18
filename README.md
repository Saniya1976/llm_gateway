# Minimal LLM Gateway

A small HTTP service that sits between callers and OpenRouter. It issues virtual gateway keys, enforces a per-key request budget atomically in PostgreSQL, logs per-request usage, and falls back to a secondary model when the primary fails.

## Stack
- TypeScript + Fastify
- PostgreSQL (`pg`, raw SQL, no ORM)
- OpenRouter (`https://openrouter.ai/api/v1/chat/completions`)
- Deploy target: Render

## Architecture

```text
Client
  │  POST /v1/chat/completions
  │  Authorization: Bearer gw_<key>
  ▼
Gateway (Fastify)
  │  1. SHA-256 hash key → lookup api_keys → invalid = 401
  │  2. Atomic budget reservation:
  │     UPDATE api_keys SET used_requests = used_requests + 1
  │     WHERE key_hash = $1 AND used_requests < budget_requests
  │     RETURNING id, used_requests, budget_requests
  │     No row → 429 budget_exceeded
  │  3. Call OpenRouter primary (15s timeout)
  │     fail → retry once → fail → fallback model → fail → 503
  │  4. Insert usage_logs row (success / fallback / error)
  │  5. Return provider response (OpenAI-compatible shape)
  ▼
Client receives 200 / 429 / 503
```

## Try it

**Live URL:** https://llm-gateway-jc2q.onrender.com

```bash
# Valid request
curl -X POST https://llm-gateway-jc2q.onrender.com/v1/chat/completions \
  -H "Authorization: Bearer gw_<your-key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"openrouter/free","messages":[{"role":"user","content":"Say hello in one word."}]}'

# Check usage / budget
curl "https://llm-gateway-jc2q.onrender.com/usage?key=gw_<your-key>"
```

![live curl test](./screenshots/Screenshot%202026-12-18%20175958.png)

> Free Render web services spin down after 15 minutes of inactivity. The first request after idle may take ~1 minute to wake up.

## Endpoints

- `POST /v1/chat/completions` — proxy endpoint (OpenAI-compatible request body)
- `GET /usage?key=<raw_key>` — budget and usage logs for a key
- `GET /health` — health check

## Environment variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `OPENROUTER_API_KEY` | Server-side provider key (never exposed to clients) |
| `PRIMARY_MODEL` | Default `openrouter/free` |
| `FALLBACK_MODEL` | Default `liquid/lfm-3-1.7b:free` |
| `PORT` | Injected by the platform |

## Local setup

```bash
npm install
npm run build
node dist/index.js
```

On first boot, the server creates a default gateway key if `api_keys` is empty and prints the raw key to logs once. Copy it — it is not stored raw anywhere.

## Local test results

All tests below were run locally against PostgreSQL with `curl`.

### 1. Valid request returns 200 with real token usage

**Command:**
```bash
curl -s -o /tmp/t2.json -w "status: %{http_code}\n" -X POST http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openrouter/free","messages":[{"role":"user","content":"Say hello in one word."}]}'
head -c 500 /tmp/t2.json
```

**Result:**
```
status: 200
{"id":"gen-1797580725-4yS5QOkluJkD1qWgPcbj","object":"chat.completion","model":"nvidia/nemotron-3.5-super-vl:free","provider":"Nvidia", ... "usage":{"prompt_tokens":17,"completion_tokens":53,"total_tokens":70}}
```

`openrouter/free` routed the request to an available free model and returned a real completion with token usage populated.

![valid request](./screenshots/01-valid-200.png)

### 2. Invalid key returns 401

**Command:**
```bash
curl -s -w "\nHTTP %{http_code}\n" -X POST http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer gw_notarealkey" \
  -H "Content-Type: application/json" \
  -d '{"model":"openrouter/free","messages":[{"role":"user","content":"hi"}]}'
```

**Result:**
```
{"error":"invalid_key"}
HTTP 401
```

The gateway hashed the presented key, found no matching `api_keys` row, and rejected before any provider call.

![invalid key](./screenshots/02-invalid-401.png)

### 3. Budget enforcement returns 429 when exhausted

**Setup:** set `budget_requests = used_requests` so zero slots remain.

**Command:**
```bash
curl -s -w "\nHTTP %{http_code}\n" -X POST http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openrouter/free","messages":[{"role":"user","content":"hi"}]}'
```

**Result:**
```
{"error":"budget_exceeded","used":5,"budget":1}
HTTP 429
```

The atomic `UPDATE ... WHERE used_requests < budget_requests RETURNING` matched zero rows, so the gateway returned 429 without calling the provider and without inserting a usage log row.

![budget 429](./screenshots/03-budget-429.png)

### 4. Concurrency: two simultaneous requests on a key with 1 slot remaining

**Setup:** `budget_requests = used_requests + 1` (exactly one slot left), then fire two parallel requests.

**Command:**
```bash
for i in 1 2; do
  curl -s -o /tmp/r$i.json -w "req$i: %{http_code}\n" -X POST http://127.0.0.1:3000/v1/chat/completions \
    -H "Authorization: Bearer $KEY" \
    -H "Content-Type: application/json" \
    -d '{"model":"openrouter/free","messages":[{"role":"user","content":"hi"}]}' &
done
wait
cat /tmp/r1.json; echo; cat /tmp/r2.json; echo
```

**Result:**
```
req2: 429
req1: 200
{"id":"gen-1797580725-4yS5QOkluJkD1qWgPcbj","model":"nvidia/nemotron-3.5-super-vl:free","provider":"Nvidia", ... "usage":{"prompt_tokens":17,"completion_tokens":53,"total_tokens":70}}
{"error":"budget_exceeded","used":6,"budget":6}
```

One request won (200), one lost (429). `used_requests` never exceeded `budget_requests`. This is the atomic `UPDATE ... WHERE used_requests < budget_requests RETURNING` under PostgreSQL's row lock — no application mutex, no SELECT-then-UPDATE race.

![concurrency 200 and 429](./screenshots/04-concurrency-200-429.png)

### 5. Usage logging endpoint

**Command:**
```bash
curl -s "http://127.0.0.1:3000/usage?key=$KEY" | python3 -m json.tool
```

**Result:** returns `key_id`, `label`, `used_requests`, `budget_requests`, and a `logs` array. Each log row contains `model`, `provider`, `prompt_tokens`, `completion_tokens`, `total_tokens`, `estimated_cost_usd`, `status` (`success` / `fallback` / `error`), `error_message`, `created_at`.

![usage](./screenshots/05-usage.png)

### 6. Fallback path

**Observed during testing:** the originally configured free models (`deepseek/deepseek-chat:free`, `meta-llama/llama-3.3-70b-instruct:free`) returned `model_missing`. A later pair (`google/gemma-4-31b-it:free`, `z-ai/glm-5.3:free`) returned upstream `Provider returned error`. In both cases the gateway retried primary once, tried fallback, then returned `503 {"error":"provider_unavailable"}` and logged `status='error'` with the failure detail.

After switching defaults to `openrouter/free` (primary) and `liquid/lfm-3-1.7b:free` (fallback), a request fell through to the fallback and succeeded, logged with real tokens (`16 prompt / 82 completion`).

## Design decisions

See [DECISIONS.md](./DECISIONS.md) for the full writeup: request lifecycle, why request-count budget, why atomic UPDATE, fallback policy, concurrency handling, what was deliberately not built, least confident decision, and where it breaks.

## AI usage

See [AI-LOG.md](./AI-LOG.md).