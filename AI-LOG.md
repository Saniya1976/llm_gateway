# AI Usage Log

AI was used as a force multiplier for scaffolding and drafting, while **I (the human) did most of the actual engineering, debugging, testing, and verification**.

## 1. Which AI Tools/Models Used and For What

- **Tools/Models:** Cursor , Antigravity, and ChatGPT.
- **Used for:** Initial scaffolding, Fastify route structure, SQL drafts, debugging help, and drafting documentation.
- **Division of work:** AI generated boilerplate and drafts; I drove the architecture, ran all tests, debugged errors, and made all final judgment calls.

## 2. One Place AI Was Wrong or Misleading, and How I Caught It

- **The mistake:** AI initially suggested a `SELECT`-then-`UPDATE` budget check (read `used_requests`, compare in application code, then `UPDATE`).
- **How I caught it:** I spotted the race condition: two concurrent requests can both read `used=99, budget=100`, both pass the check, and both `UPDATE` → `used=101`.
- **The fix:** Replaced it with a single atomic `UPDATE ... WHERE used_requests < budget_requests RETURNING`.
- **Verification:** Proved with a concurrency test (one `200`, one `429`, `used=6, budget=6`).

## 3. One Place I Overrode AI's Suggestion, and Why

- **The suggestion:** AI suggested adding a circuit breaker around the provider call.
- **Why I cut it:** The state complexity (open / half-open / closed, thresholds, cooldowns, probe logic) is not justified for one caller on a free tier. One retry plus a fallback model is enough, and `503` is honest when all attempts fail.

## 4. How I Stayed in Control of Code I Didn't Type by Hand

- **Secrets:** `OPENROUTER_API_KEY` is read only from environment variables, never logged, returned, or stored; gateway keys are hashed with SHA-256; `.env` is gitignored.
- **Budget logic:** Reviewed the atomic `UPDATE` line by line, ran the concurrency test, and confirmed a rejected `429` does not call the provider or create a usage log.
- **Provider call:** Verified fallback behavior with real failures (`model_missing`, `Provider returned error`, `503` error logs, then fallback success with real tokens).
- **Ownership:** I can explain every piece of the codebase and defend every decision.

## 5. Something Learned From Scratch This Weekend

- **PostgreSQL atomic `UPDATE ... WHERE ... RETURNING`** as a concurrency primitive (the row lock re-evaluates `WHERE` after acquiring the lock).
- **OpenRouter free-tier volatility:** `model_missing`, upstream `Provider returned error`, failed attempts still burn daily quota (20 req/min, 50/day), and `openrouter/free` acts as a more stable auto-router default.
- **`dotenv` CRLF gotcha:** `.env` had `\r\n` line endings, causing `dotenv` to load 0 variables until fixed with `sed -i 's/\r$//' .env`.

## 6. What I Personally Did

- Caught the `SELECT`-then-`UPDATE` race and fixed it to an atomic `UPDATE`.
- Cut the circuit breaker.
- Ran the concurrency test and confirmed `200`/`429`.
- Ran fallback tests and confirmed `503` + fallback success.
- Fixed the `.env` CRLF issue.
- Switched dead free models to `openrouter/free`.
- Verified `.env` is not tracked by git.
- Rotated exposed secrets.
- Drove all local testing and Render deployment verification.

AI was a force multiplier for boilerplate and doc drafts; the judgment, debugging, testing, and control are mine.
