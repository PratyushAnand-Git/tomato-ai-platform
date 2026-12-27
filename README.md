# 🍅 Tomato AI Platform

**The OpenAI-compatible LLM gateway, control plane, async trace pipeline, semantic cache, guardrails engine, prompt registry, eval runner, observability dashboard, refund agent, and MCP server that 40 product teams ship on.**

> See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full system diagram, ER data model, resilience state machines, anti-wrong-answer cache guards, and scaling trade-offs.

---

## Live Deployment & Public Access

- **Unified single-container entrypoint**: `node scripts/start-prod.mjs` serves the built Admin UI **and** proxies `/v1/*`, `/api/eval/*`, `/metrics`, and `/api/*` on a single port (`$PORT`, default `8080`) with auto-seeding on cold start.
- **1-click Render Blueprint**: [`render.yaml`](./render.yaml) deploys the full stack (Gateway + Control Plane + Trace Worker + Eval Runner + Admin UI) with **Google Gemini** and **Groq** free-tier real providers.
- **Incognito-ready**: No login wall blocks the dashboard or evaluation hooks; create isolated team API keys anytime via **Teams & Budgets** or `POST /api/eval/team`.

> **Environment Variables to set on your host (Render / Railway / Fly.io):**
> ```env
> ENABLE_EVAL_HOOKS=true
> ENABLE_MOCK_PROVIDERS=false
> GEMINI_API_KEY=<your_google_ai_studio_key>
> GROQ_API_KEY=<your_groq_console_key>
> ```

---

## Quickstart (Local)

### Option 1: Zero-Daemon Local Mode (Node.js ≥ 22 + pnpm)
Uses Node's built-in `node:sqlite` (WAL mode) and a durable local trace queue. Paste your free-tier `GEMINI_API_KEY` and `GROQ_API_KEY` into `.env` (or keep `ENABLE_MOCK_PROVIDERS=true` for completely offline testing).

```bash
cp .env.example .env
pnpm install
pnpm build
pnpm seed          # Seeds 6 teams, prompts v1/v2, eval dataset, and 48 sample traces
pnpm dev           # Starts all services (UI :5173, Gateway :3000, Control Plane :3001)
```

- **Admin UI**: http://localhost:5173
- **Gateway (Data Plane)**: http://localhost:3000
- **Control Plane API**: http://localhost:3001

Run the Refund-Resolution Agent (M8):
```bash
pnpm agent "My biryani in order ORD-1001 arrived cold and 35 minutes late. Call 9876543210 for refund."
```

Run the MCP Server (Bonus):
```bash
pnpm mcp
```

### Option 2: Docker Compose (Postgres + pgvector + Redis Streams)
```bash
cp .env.example .env
docker compose up --build
```

### Option 3: Production Single-Container Smoke Test
```bash
pnpm build
PORT=8080 node scripts/start-prod.mjs
```

---

## Test Logins & API Key Provisioning

- **Admin UI**: Open directly in an incognito window — no account login required for the demo control plane.
- **No secrets committed**: API keys are generated with `crypto.randomBytes` and stored strictly as **SHA-256 hashes** (`api_keys.key_hash`). `.env` and `data/*.db` are gitignored.
- **Create a fresh test team & API key via API**:
  ```bash
  curl -X POST http://localhost:3000/api/eval/team \
    -H "Content-Type: application/json" \
    -d '{"rpm": 60, "budget_inr": 100, "blocked_topics": ["crypto"]}'
  # Returns: { "api_key": "tm_...", "team_id": "...", ... }
  ```
- **Seeded teams** (created locally by `pnpm seed`; issue new keys from **Teams & Budgets** in the UI):
  - `Customer Support` (`cheapest`, shadow enabled)
  - `Delivery ETA` (`fastest`, A/B split enabled)
  - `Search & Discovery` (`fastest`)
  - `Trust & Safety` (`best_quality`)
  - `Growth & Retention` (`cheapest`, blocks `gambling, crypto`)
  - `Merchant Ops` (`cheapest`)

---

## Configuration (`.env.example`)

All supported environment variables are documented in [`.env.example`](./.env.example):

| Variable | Default | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | _(empty)_ | Google AI Studio free-tier key (`gemini-3.5-flash-lite`, `gemini-3.8-flash`) |
| `GROQ_API_KEY` | _(empty)_ | Groq free-tier key (`openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`) |
| `OPENAI_API_KEY` | _(empty)_ | Optional OpenAI key (also enables `text-embedding-3-small` cache embeddings) |
| `ANTHROPIC_API_KEY` | _(empty)_ | Optional Anthropic key (native Messages API adapter) |
| `ENABLE_MOCK_PROVIDERS` | `true` | Set `false` in production so only real configured providers are exposed |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/team` and `GET /api/eval/providers` |
| `DB_BACKEND` / `SQLITE_PATH` | `sqlite` / `./data/tomato.db` | Always resolved from repo root across all services |
| `QUEUE_BACKEND` / `REDIS_URL` | `local` / `redis://localhost:6379` | Async trace pipeline (`local` SQLite queue or `redis` Streams) |
| `SEMANTIC_CACHE_THRESHOLD` | `0.92` | Default per-team cosine similarity threshold |
| `CIRCUIT_BREAKER_FAILURE_THRESHOLD` | `3` | Consecutive failures to open provider circuit breaker |
| `CIRCUIT_BREAKER_COOLDOWN_MS` | `15000` | Cooldown before `OPEN → HALF_OPEN` probe |
| `USD_TO_INR` | `84.5` | Currency conversion rate for ₹ cost accounting |

---

## Required Endpoints & Tool Names (Kept Exactly)

### Data Plane & Automated Eval Hooks
| Endpoint | Description |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI-compatible API (`Authorization: Bearer <key>`, `stream: true` SSE, `tools`, `response_format: json_schema`). Unknown model names (e.g. `"model": "auto"`) route by team policy. |
| `GET /v1/models` | Lists available models plus `"auto"`. |
| `X-Tomato-Chaos: fail-provider=<name>` | Forces that provider to fail for that request only so automatic fallback kicks in and the request still succeeds. |
| `POST /api/eval/team` | Optional `{"rpm", "budget_inr", "blocked_topics"}` → creates a team with one key and returns `{"api_key"}`. |
| `GET /api/eval/providers` | Returns `{"providers": ["gemini", "groq"]}` (exact names accepted by `X-Tomato-Chaos`). |
| `GET /metrics` | Prometheus metrics including `tomato_cache_hit_rate`, `tomato_circuit_breaker_state`, `tomato_pii_redactions_total`. |

### Control Plane API
- `GET /api/overview?hours=24`
- `GET / POST /api/teams`, `PATCH /api/teams/:id`, `POST /api/teams/:id/reset-spend`, `POST /api/teams/:id/keys`, `DELETE /api/keys/:id`
- `GET / POST /api/policies`
- `GET / POST /api/prompts`, `POST /api/prompts/:slug/versions`, `POST /api/prompts/:slug/promote`
- `GET / POST /api/evals/datasets`, `GET / POST /api/evals/runs`, `GET /api/evals/runs/:id`
- `GET /api/traces`, `GET /api/shadow`, `GET /api/cache/stats`, `POST /api/cache/clear`, `GET /api/providers/health`
- `GET /api/orders`, `POST /api/agent/refund`

### Refund Agent Tools (`apps/refund-agent`)
- `lookup_order(order_id)`
- `check_refund_policy(order_id, issue)`
- `issue_refund(order_id, amount_inr, reason)`
- `escalate_to_human(order_id, reason)`

### MCP Server Tools (`services/mcp-server`)
- `top_spending_teams(hours?, limit?)`
- `get_platform_summary(hours?)`
- `get_team_usage(team)`
- `get_circuit_breaker_status()`
- `list_recent_errors(limit?)`
- `compare_prompt_versions()`
- `get_cache_stats()`

---

## Feature Status

| ID | Requirement | Status | Verification |
| --- | --- | --- | --- |
| **M1** | OpenAI-compatible gateway, SSE streaming, tool calls, 2+ real providers (`gemini`, `groq`), per-team API keys | ✅ Complete | Verified live on Gemini & Groq + integration suite |
| **M2** | Routing policies (`cheapest`, `fastest`, `best_quality`), retries + jittered backoff, circuit breaker, fallback, `X-Tomato-Chaos` | ✅ Complete | Live failover `gemini → groq` verified |
| **M3** | Per-team token & ₹ INR budgets, per-key sliding-window RPM, clear `429` errors, provider token accounting | ✅ Complete | Unit + integration tests pass |
| **M4** | Embedding-based semantic cache, configurable threshold & TTL, per-team isolation, entity-conflict guard, hit-rate metric | ✅ Complete | Unit + integration tests pass |
| **M5** | PII redaction (phone, email, Aadhaar, PAN) before provider & logs, blocked-topics `400`, JSON schema validation + 1 auto-repair retry | ✅ Complete | Unit + integration tests pass |
| **M6** | Versioned prompts with `{{variables}}`, eval datasets, async eval runs comparing v1 vs v2 × 2 models, zero-deploy promotion | ✅ Complete | Integration test passes (`v1: 0% → v2: 100%`) |
| **M7** | Async trace pipeline (`gateway → queue → trace-worker → store`), dashboard with p50/p95 latency, error rate, spend by team | ✅ Complete | Verified in Admin UI & `/api/overview` |
| **M8** | Refund-Resolution Agent with 4 tools on mock orders DB running strictly through the Gateway | ✅ Complete | Live Gemini run: 4 steps, `₹240` refunded, 4 traces logged |
| **G1** | Admin UI for teams, keys, budgets, policies, prompts, evals, traces, playground & agent | ✅ Complete | Clean light-mode React + Tailwind + Recharts UI |
| **G2** | Load test: 50 concurrent SSE streams, gateway overhead p95 `< 50 ms` | ✅ Complete | Measured p95 overhead **`0.70 ms`** |
| **G3** | Shadow traffic to candidate model with similarity / latency / cost comparison report | ✅ Complete | Non-blocking `setImmediate()` fan-out |
| **Bonus 1** | MCP Server over the platform (`services/mcp-server`) | ✅ Complete | Verified `initialize`, `tools/list`, `tools/call` |
| **Bonus 2** | A/B routing with online metrics | ✅ Complete | Split ratio & live metrics in Overview/Routing |
| **Bonus 3** | Hindi / Devanagari PII detection & redaction (`०-९` + Hindi contexts) | ✅ Complete | Unit + integration tests pass |

---

## Verification & Load Test Results

### Automated Tests
- **Unit tests** (`pnpm test:unit`): **13 / 13 passed** (`tests/unit/guardrails.test.ts`, `tests/unit/core.test.ts`)
- **Integration tests** (`pnpm test:integration`): **8 / 8 passed** (`tests/integration/platform.test.ts`) covering eval hooks, SSE streaming, tool calls, chaos failover, RPM/INR 429s, semantic cache isolation & entity guards, EN+Hindi PII redaction, blocked topics, JSON schema 1-shot repair, prompt v1 vs v2 eval runs & promotion, async trace pipeline, and the Refund Agent
- **Live provider checks** (with `ENABLE_MOCK_PROVIDERS=false`):
  - `GET /api/eval/providers` → `{"providers":["gemini","groq"]}`
  - `POST /v1/chat/completions` (`model: "auto"`) → `200` via `gemini / gemini-3.5-flash-lite`
  - `X-Tomato-Chaos: fail-provider=gemini` → `200` via `groq / openai/gpt-oss-20b` (`fallback_used: true`)
  - Refund Agent (`ORD-1001`) → `lookup_order → check_refund_policy → issue_refund (₹240)` → 4 traces, `2,615` tokens, `₹0.020375`

### Measured Load Test Results (G2 — 50 Concurrent SSE Streams)
Run against Gateway (`:4501`) + local HTTP mock provider service (`MOCK_PROVIDER_LATENCY_MS=15`):

| Metric | Measured Value | Target |
| --- | --- | --- |
| Concurrency | `50` concurrent SSE streams | `50` |
| Succeeded | `50 / 50` (100%) | 100% |
| Total wall time | `349.23 ms` | — |
| Throughput | `143.2 streams/sec` | — |
| End-to-end p50 / p95 / p99 | `324.55 / 341.95 / 342.38 ms` | — |
| **Gateway overhead p50** | **`0.37 ms`** | — |
| **Gateway overhead p95** | **`0.70 ms`** | **`< 50 ms` ✅** |
| **Gateway overhead p99** | **`0.77 ms`** | — |

---

## Walkthrough Q&A

1. **Where does the hot path end?** Immediately when the HTTP response (or final `data: [DONE]` SSE frame) is flushed to the socket in `services/gateway/src/index.ts`. Spend accounting, cache writes, shadow requests, and trace enqueueing all run off-path via `setImmediate()`.
2. **How does the circuit breaker open and close?** After `3` consecutive retryable failures (`429`, `5xx`, timeout), state transitions `CLOSED → OPEN` for `15s`. After cooldown, the next request moves it to `HALF_OPEN`; `2` consecutive successes close it back to `CLOSED`, while any failure re-opens it.
3. **How do you stop the cache from serving a wrong answer?** Strict `team_id` + `model_scope` isolation, entity/negation conflict guards (`ORD-101` never matches `ORD-102`), tool/schema/high-temp bypass, PII-redacted keys, and configurable threshold/TTL.
4. **What breaks first at 10× traffic?** SQLite single-writer lock contention and linear cache scan (`LIMIT 200`). Fix: set `DB_BACKEND=postgres` (`pgvector` HNSW ANN index) and `QUEUE_BACKEND=redis` (Redis Streams + Lua atomic sliding-window RPM) across stateless gateway replicas.

---

## AI Usage Log

| Stage | AI Assistance Used | Human Review / Verification |
| --- | --- | --- |
| Monorepo scaffolding | Generated TypeScript workspace packages (`shared`, `guardrails`, `providers`), 5 backend services, Admin UI, and Refund Agent. | Verified full `pnpm build` across all 11 workspace packages (`0` TypeScript errors). |
| Free-tier provider setup | Updated Gemini (`gemini-3.5-flash-lite`, `gemini-3.8-flash`) and Groq (`openai/gpt-oss-20b`, `openai/gpt-oss-120b`) free-tier models; fixed Gemini rejecting unknown `metadata` fields. | Configured real keys locally in `.env` (gitignored) and verified live routing, streaming, chaos failover, and multi-step tool calling. |
| UI redesign & DB path fix | Redesigned Admin UI into a minimalist light theme; diagnosed and fixed relative `SQLITE_PATH` resolving per service directory instead of repo root. | Verified live metrics in browser & API (`57` requests, `10` teams, `gemini`/`groq` `CLOSED`). |
| Tests, load test & docs | Authored unit tests, multi-service integration tests, 50-stream SSE load benchmark, `ARCHITECTURE.md`, `render.yaml`, and unified `start-prod.mjs`. | Executed `pnpm test:unit` (`13/13`), `pnpm test:integration` (`8/8`), `pnpm loadtest` (`0.70 ms` p95 overhead), and MCP stdio smoke test. |
