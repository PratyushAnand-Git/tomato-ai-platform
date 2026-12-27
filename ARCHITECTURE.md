# Architecture — Tomato AI Platform

This document describes the system topology, request lifecycle, data model, resilience mechanisms, safety guarantees, and scaling trade-offs for Tomato's internal LLM gateway and control plane.

---

## 1. System Diagram

```mermaid
flowchart LR
    subgraph Clients["Callers"]
        Teams["40 Product Teams"]
        Agent["Tomato Refund Agent (M8)"]
        EvalTests["Automated Eval Harness"]
    end

    subgraph Edge["Unified Entry (Dev Vite :5173 / Prod start-prod.mjs :8080)"]
        UI["Admin UI\n(React + Vite + Tailwind + Recharts)"]
    end

    subgraph DataPlane["Gateway Data Plane (:3000)"]
        Auth["L1 Auth Cache\n(SHA-256 key lookup)"]
        RL["Sliding-Window RPM\n+ INR/Token Budgets"]
        Guard["Guardrails Engine\n(Blocked Topics + EN/HI PII)"]
        Cache["Semantic Cache\n(Per-team vectors + Entity guard)"]
        Router["Policy Router\n(cheapest / fastest / best_quality / A/B)"]
        CB["Circuit Breaker\n(CLOSED / OPEN / HALF_OPEN)"]
    end

    subgraph Providers["Upstream LLM Providers"]
        Gemini["Google Gemini\n(gemini-3.5-flash-lite / 3.8-flash)"]
        Groq["Groq\n(openai/gpt-oss-20b / 120b)"]
        OpenAI["OpenAI (optional)"]
        Anthropic["Anthropic (optional)"]
        Mock["Local Mock Providers (:4000)"]
    end

    subgraph Async["Off-Hot-Path Services"]
        Queue["Trace Queue\n(Redis Streams / SQLite queue)"]
        TW["Trace Worker"]
        Shadow["Shadow Comparison Runner"]
        ER["Eval Runner\n(v1 vs v2 x 2 models)"]
    end

    subgraph Control["Control Plane & Storage"]
        CP["Control Plane API (:3001)"]
        DB["Primary Store\n(SQLite WAL / Postgres + pgvector)"]
        MCP["MCP Server\n(stdio JSON-RPC 2.0)"]
    end

    Teams & Agent & EvalTests -->|"POST /v1/chat/completions"| Auth
    UI --> CP
    Auth --> RL --> Guard --> Cache
    Cache -->|"MISS"| Router --> CB
    CB --> Gemini & Groq & OpenAI & Anthropic & Mock
    Cache -.->|"HIT (0 provider call)"| Teams
    CB -.->|"setImmediate()"| Queue
    Router -.->|"setImmediate() sample"| Shadow
    Shadow --> DB
    Queue --> TW --> DB
    CP <--> DB
    ER -->|"Calls live Gateway"| Auth
    ER <--> DB
    MCP --> DB
```

---

## 2. Service Boundaries & Hot Path

| Service | Entry Point | Port | Responsibility |
| --- | --- | --- | --- |
| **Gateway (Data Plane)** | `services/gateway/src/index.ts` | `3000` | Hot-path OpenAI-compatible API, auth, RPM/budget limits, PII redaction, blocked topics, semantic cache, routing, retries, circuit breaker, fallback, schema repair, SSE streaming, eval hooks. |
| **Control Plane API** | `services/control-plane/src/index.ts` | `3001` | CRUD for teams, API keys, budgets, routing policies, versioned prompts & promotion, eval datasets/runs, traces explorer, shadow diffs, analytics, and refund agent endpoint. |
| **Trace Worker** | `services/trace-worker/src/index.ts` | — | Drains the trace queue (`Redis Streams` or durable local queue) into the `traces` table. Never blocks a live LLM request. |
| **Eval Runner** | `services/eval-runner/src/index.ts` | — | Polls queued eval runs, executes prompt `v1` vs `v2` across multiple models **through the live Gateway**, scores outputs, and stores summary metrics. |
| **Mock Providers** | `services/mock-providers/src/index.ts` | `4000` | Deterministic HTTP simulator for offline CI, automated tests, and load tests (`ENABLE_MOCK_PROVIDERS=true`). Disabled in live mode. |
| **MCP Server (Bonus)** | `services/mcp-server/src/index.ts` | stdio | JSON-RPC 2.0 server exposing 7 operational tools (`top_spending_teams`, `get_platform_summary`, `get_team_usage`, `get_circuit_breaker_status`, `list_recent_errors`, `compare_prompt_versions`, `get_cache_stats`). |
| **Admin UI** | `apps/admin-ui/src/App.tsx` | `5173` | Light-mode React dashboard for observability, teams/keys/budgets, routing/shadow/A/B, prompts/evals, traces, playground, and refund agent. |
| **Refund Agent (M8)** | `apps/refund-agent/src/index.ts` | lib/CLI | Tool-calling customer support agent over a mock orders DB (`lookup_order`, `check_refund_policy`, `issue_refund`, `escalate_to_human`) that calls LLMs exclusively through the Gateway. |

### Where the Hot Path Ends
The hot path ends immediately when `reply.code(200).send(...)` (or the final `data: [DONE]\n\n` SSE frame) is flushed to the client socket in `services/gateway/src/index.ts`. Everything after that runs asynchronously via `setImmediate()`:
- Team spend ledger updates (`spent_inr`, `spent_tokens`) and `api_keys.last_used_at`
- Semantic cache insertion (embedding already computed during lookup)
- Shadow traffic fan-out to the candidate model
- Double-redacted trace event publication to `trace_queue` / Redis Streams
- Circuit breaker state snapshot persistence to `provider_health`

This keeps measured gateway overhead at **p50 `0.37 ms` / p95 `0.70 ms`** across 50 concurrent SSE streams (target `< 50 ms`).

---

## 3. Data Model

Defined in `packages/shared/src/db.ts` (SQLite WAL for zero-daemon dev & single-container deploy; Postgres + `pgvector` + Redis Streams ready via `docker-compose.yml`).

```mermaid
erDiagram
    routing_policies ||--o{ teams : "used by"
    teams ||--o{ api_keys : "owns"
    teams ||--o{ traces : "generates"
    teams ||--o{ semantic_cache : "isolates"
    prompts ||--o{ prompt_versions : "versions"
    eval_datasets ||--o{ eval_dataset_items : "contains"
    eval_datasets ||--o{ eval_runs : "evaluates"
    eval_runs ||--o{ eval_results : "records"
    traces ||--o{ shadow_comparisons : "compares"

    routing_policies {
        text id PK
        text name UNIQUE
        text strategy "cheapest | fastest | best_quality"
        text targets_json
        int max_retries
        int timeout_ms
    }

    teams {
        text id PK
        text slug UNIQUE
        text routing_policy_id FK
        text routing_strategy
        int rpm_limit
        real budget_inr
        int budget_tokens
        real spent_inr
        int spent_tokens
        text blocked_topics_json
        int cache_enabled
        real cache_threshold
        int cache_ttl_seconds
        int shadow_enabled
        int ab_enabled
    }

    api_keys {
        text id PK
        text team_id FK
        text key_prefix
        text key_hash UNIQUE "SHA-256"
        int rpm_limit
        int is_active
    }

    traces {
        text id PK
        text team_id FK
        text provider
        text model
        int status_code
        int prompt_tokens
        int completion_tokens
        real cost_inr
        real total_latency_ms
        real gateway_overhead_ms
        int cache_hit
        int fallback_used
        int pii_redacted_count
        int schema_repaired
        text redacted_prompt_preview
        text redacted_response_preview
    }

    semantic_cache {
        text id PK
        text team_id FK
        text model_scope
        text exact_hash
        text entity_signature_json
        text embedding_json
        text response_json
        text expires_at
    }

    prompts {
        text id PK
        text slug UNIQUE
        int active_version
    }

    prompt_versions {
        text id PK
        text prompt_id FK
        int version
        text system_template
        text user_template
        text variables_json
    }
```

Additional operational tables:
- `trace_queue` — durable local FIFO stream queue (`status`: `pending` → `done` | `dead_letter`, with retry attempts) when `QUEUE_BACKEND=local`.
- `provider_health` — latest circuit breaker snapshot per provider (`CLOSED`, `OPEN`, `HALF_OPEN`, failure/request counters, cooldown timestamps).

---

## 4. Resilience & Safety Mechanics

### Circuit Breaker (`services/gateway/src/circuit-breaker.ts`)
- **CLOSED → OPEN**: After `CIRCUIT_BREAKER_FAILURE_THRESHOLD` (default `3`) consecutive retryable errors (`429`, `408`, `5xx`, timeout), requests fail fast to the next fallback target for `CIRCUIT_BREAKER_COOLDOWN_MS` (default `15s`).
- **OPEN → HALF_OPEN**: Once cooldown elapses, the next request probes the provider.
- **HALF_OPEN → CLOSED / OPEN**: `CIRCUIT_BREAKER_HALF_OPEN_SUCCESS_THRESHOLD` (default `2`) consecutive successes close the breaker; any failure immediately re-opens it.
- **Per-request Chaos Header**: `X-Tomato-Chaos: fail-provider=<name>` simulates failure for **that request only** without tripping the global circuit breaker for other teams.

### Anti-Wrong-Answer Semantic Cache (`packages/shared/src/embeddings.ts`)
1. **Strict tenant isolation**: Lookup is always scoped by `team_id` + `model_scope`.
2. **Entity & negation conflict guard**: `extractEntitySignature()` pulls order IDs (`ORD-101`), numeric values, and negation markers (`not`, `never`, `without`). Even at `0.99` cosine similarity, a query about `ORD-101` will **never** return a cached response for `ORD-102`.
3. **Bypass rules**: Streaming (`stream: true`), tool calls (`tools`), structured JSON Schema outputs, and high-temperature requests (`temperature > 0.7`) always bypass cache.
4. **PII-safe keys**: Redaction runs *before* hashing/embedding so sensitive customer data is never cached.

### Guardrails (`packages/guardrails/src/`)
- **English & Hindi PII Redaction**: Redacts phone numbers, emails, Aadhaar (`12` digits), PAN (`[A-Z]{5}\d{4}[A-Z]`), Devanagari digits (`०-९`), and Hindi keyword contexts (`आधार`, `फ़ोन`, `मोबाइल`, `नंबर`) **before** the upstream provider call and again before writing trace previews.
- **Blocked Topics**: Case-insensitive per-team policy returning HTTP `400` (`policy_violation`).
- **JSON Schema Auto-Repair**: Validates output against `response_format.json_schema.schema` and performs at most **one** repair retry appending exact validation errors.

---

## 5. Key Trade-offs & Scaling at 10× Traffic

| Decision | Trade-off Chosen | What Changes at 10× Traffic |
| --- | --- | --- |
| **SQLite WAL default + Postgres/pgvector compose** | Zero-daemon developer setup & single-container deploy vs. single-writer lock ceiling. | Switch `DB_BACKEND=postgres` with `pgvector` HNSW index for horizontal multi-replica gateway scaling and sub-ms ANN cache search. |
| **In-memory sliding-window RPM** | Sub-millisecond hot-path check vs. per-replica state. | Move counter to Redis Lua sorted-set script (`QUEUE_BACKEND=redis`) for globally consistent RPM across replicas. |
| **Local hashed embeddings (with OpenAI embedding fallback)** | Zero extra network hop & zero cost vs. weaker deep paraphrase recall than dense transformer embeddings. | Plug in `text-embedding-3-small` or a self-hosted BGE model when `OPENAI_API_KEY` or a local embedder is configured. |
| **Fire-and-forget `setImmediate()` trace writes** | Zero added tail latency on user requests vs. tiny risk of losing in-flight traces on abrupt `SIGKILL`. | Enable `QUEUE_BACKEND=redis` with Redis Streams AOF + consumer-group ACKs and dead-letter queue alerts. |
| **Strip non-standard `metadata` field upstream** | Guarantees compatibility with strict OpenAI-compat providers like Google Gemini while still recording full `metadata` in Tomato traces. | Maintain explicit per-provider request allow-lists as more providers are added. |
