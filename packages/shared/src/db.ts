import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
import {
  ApiKey,
  CircuitBreakerSnapshot,
  EvalDataset,
  EvalDatasetItem,
  EvalResult,
  EvalRun,
  EvalRunVariant,
  EvalVariantSummary,
  Prompt,
  PromptVersion,
  RoutingPolicy,
  RoutingStrategy,
  ShadowComparison,
  Team,
  TraceEvent,
} from './types.js';
import { generateId } from './crypto.js';
import { cosineSimilarity, hasEntityConflict } from './embeddings.js';

export interface SemanticCacheLookupResult {
  hit: boolean;
  responseJson?: string;
  similarity?: number;
  cacheKeyId?: string;
  provider?: string;
  model?: string;
}

export interface QueuedTraceMessage {
  id: number;
  event: TraceEvent;
  attempts: number;
  createdAt: string;
}

export interface AnalyticsSummary {
  windowHours: number;
  totalRequests: number;
  errorCount: number;
  errorRate: number;
  cacheHits: number;
  cacheHitRate: number;
  fallbackCount: number;
  fallbackRate: number;
  piiRedactedTotal: number;
  totalTokens: number;
  totalCostInr: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  avgOverheadMs: number;
  p95OverheadMs: number;
  spendByTeam: Array<{
    teamId: string;
    teamName: string;
    requests: number;
    tokens: number;
    costInr: number;
    budgetInr: number;
    errorRate: number;
  }>;
  byProvider: Array<{
    provider: string;
    requests: number;
    errorCount: number;
    avgLatencyMs: number;
    p95LatencyMs: number;
    costInr: number;
    tokens: number;
  }>;
  byAbVariant: Array<{
    variant: string;
    requests: number;
    errorRate: number;
    avgLatencyMs: number;
    avgCostInr: number;
    avgTokens: number;
  }>;
  timeseries: Array<{
    bucket: string;
    requests: number;
    errors: number;
    cacheHits: number;
    costInr: number;
    avgLatencyMs: number;
  }>;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export class TomatoDatabase {
  public readonly db: DatabaseSyncType;
  public readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS routing_policies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        strategy TEXT NOT NULL,
        targets_json TEXT NOT NULL,
        max_retries INTEGER NOT NULL DEFAULT 2,
        timeout_ms INTEGER NOT NULL DEFAULT 15000,
        shadow_target_json TEXT,
        ab_experiment_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        routing_policy_id TEXT NOT NULL,
        routing_strategy TEXT NOT NULL DEFAULT 'cheapest',
        rpm_limit INTEGER NOT NULL DEFAULT 60,
        budget_inr REAL NOT NULL DEFAULT 500,
        budget_tokens INTEGER NOT NULL DEFAULT 1000000,
        spent_inr REAL NOT NULL DEFAULT 0,
        spent_tokens INTEGER NOT NULL DEFAULT 0,
        blocked_topics_json TEXT NOT NULL DEFAULT '[]',
        cache_enabled INTEGER NOT NULL DEFAULT 1,
        cache_threshold REAL NOT NULL DEFAULT 0.92,
        cache_ttl_seconds INTEGER NOT NULL DEFAULT 3600,
        shadow_enabled INTEGER NOT NULL DEFAULT 0,
        shadow_provider TEXT,
        shadow_model TEXT,
        shadow_sample_rate REAL NOT NULL DEFAULT 1.0,
        ab_enabled INTEGER NOT NULL DEFAULT 0,
        ab_variant_a_model TEXT,
        ab_variant_b_model TEXT,
        ab_split_ratio REAL NOT NULL DEFAULT 0.5,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        rpm_limit INTEGER,
        is_active INTEGER NOT NULL DEFAULT 1,
        last_used_at TEXT,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS prompts (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        team_id TEXT,
        active_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prompt_versions (
        id TEXT PRIMARY KEY,
        prompt_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        system_template TEXT NOT NULL,
        user_template TEXT NOT NULL,
        variables_json TEXT NOT NULL DEFAULT '[]',
        model_hint TEXT,
        notes TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'platform-admin',
        created_at TEXT NOT NULL,
        UNIQUE(prompt_id, version),
        FOREIGN KEY (prompt_id) REFERENCES prompts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS eval_datasets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eval_dataset_items (
        id TEXT PRIMARY KEY,
        dataset_id TEXT NOT NULL,
        input_vars_json TEXT NOT NULL,
        expected_contains_json TEXT NOT NULL DEFAULT '[]',
        expected_regex TEXT,
        expected_json_keys_json TEXT NOT NULL DEFAULT '[]',
        label TEXT NOT NULL DEFAULT '',
        FOREIGN KEY (dataset_id) REFERENCES eval_datasets(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS eval_runs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        dataset_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        variants_json TEXT NOT NULL,
        summary_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        FOREIGN KEY (dataset_id) REFERENCES eval_datasets(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS eval_results (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        variant_key TEXT NOT NULL,
        prompt_slug TEXT NOT NULL,
        prompt_version INTEGER NOT NULL,
        model TEXT NOT NULL,
        provider TEXT NOT NULL,
        rendered_prompt TEXT NOT NULL,
        output TEXT NOT NULL,
        passed INTEGER NOT NULL,
        score REAL NOT NULL,
        reason TEXT NOT NULL,
        latency_ms REAL NOT NULL,
        tokens INTEGER NOT NULL,
        cost_inr REAL NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES eval_runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS traces (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        team_name TEXT NOT NULL,
        api_key_id TEXT NOT NULL,
        route TEXT NOT NULL,
        routing_strategy TEXT NOT NULL,
        requested_model TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_slug TEXT,
        prompt_version INTEGER,
        ab_variant TEXT,
        is_stream INTEGER NOT NULL DEFAULT 0,
        has_tools INTEGER NOT NULL DEFAULT 0,
        status_code INTEGER NOT NULL,
        error_type TEXT,
        error_message TEXT,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_inr REAL NOT NULL DEFAULT 0,
        total_latency_ms REAL NOT NULL DEFAULT 0,
        provider_latency_ms REAL NOT NULL DEFAULT 0,
        gateway_overhead_ms REAL NOT NULL DEFAULT 0,
        ttft_ms REAL,
        cache_hit INTEGER NOT NULL DEFAULT 0,
        cache_similarity REAL,
        fallback_used INTEGER NOT NULL DEFAULT 0,
        fallback_chain_json TEXT NOT NULL DEFAULT '[]',
        retry_count INTEGER NOT NULL DEFAULT 0,
        chaos_triggered INTEGER NOT NULL DEFAULT 0,
        chaos_target TEXT,
        pii_redacted_count INTEGER NOT NULL DEFAULT 0,
        pii_types_json TEXT NOT NULL DEFAULT '[]',
        blocked_topic TEXT,
        schema_validated INTEGER NOT NULL DEFAULT 0,
        schema_repaired INTEGER NOT NULL DEFAULT 0,
        redacted_prompt_preview TEXT NOT NULL DEFAULT '',
        redacted_response_preview TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_traces_team_created ON traces(team_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_traces_created ON traces(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_traces_provider ON traces(provider, created_at DESC);

      CREATE TABLE IF NOT EXISTS semantic_cache (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        model_scope TEXT NOT NULL,
        exact_hash TEXT NOT NULL,
        entity_signature_json TEXT NOT NULL,
        normalized_prompt TEXT NOT NULL,
        embedding_json TEXT NOT NULL,
        response_json TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cache_team_expires ON semantic_cache(team_id, expires_at);
      CREATE INDEX IF NOT EXISTS idx_cache_exact ON semantic_cache(team_id, model_scope, exact_hash);

      CREATE TABLE IF NOT EXISTS shadow_comparisons (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        primary_provider TEXT NOT NULL,
        primary_model TEXT NOT NULL,
        primary_latency_ms REAL NOT NULL,
        primary_cost_inr REAL NOT NULL,
        primary_output_preview TEXT NOT NULL,
        shadow_provider TEXT NOT NULL,
        shadow_model TEXT NOT NULL,
        shadow_latency_ms REAL NOT NULL,
        shadow_cost_inr REAL NOT NULL,
        shadow_output_preview TEXT NOT NULL,
        similarity_score REAL NOT NULL,
        shadow_error TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_shadow_created ON shadow_comparisons(created_at DESC);

      CREATE TABLE IF NOT EXISTS trace_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        processed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_queue_status ON trace_queue(status, id);

      CREATE TABLE IF NOT EXISTS provider_health (
        provider TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        consecutive_successes INTEGER NOT NULL DEFAULT 0,
        total_requests INTEGER NOT NULL DEFAULT 0,
        total_failures INTEGER NOT NULL DEFAULT 0,
        last_failure_at TEXT,
        opened_at TEXT,
        next_attempt_at TEXT,
        updated_at TEXT NOT NULL
      );
    `);
  }

  // ---- Routing Policies ----
  public ensureDefaultPolicies(): void {
    const existing = this.db.prepare('SELECT COUNT(*) as c FROM routing_policies').get() as { c: number };
    if (existing.c > 0) return;
    const now = new Date().toISOString();
    const defaults: Array<Omit<RoutingPolicy, 'createdAt' | 'updatedAt'>> = [
      {
        id: 'pol_cheapest',
        name: 'cheapest-default',
        strategy: 'cheapest',
        targets: [
          { provider: 'gemini', model: 'gemini-3.5-flash-lite', priority: 1 },
          { provider: 'groq', model: 'openai/gpt-oss-20b', priority: 2 },
          { provider: 'gemini', model: 'gemini-3.8-flash', priority: 3 },
          { provider: 'openai', model: 'gpt-4o-mini', priority: 4 },
          { provider: 'anthropic', model: 'claude-3-5-haiku-latest', priority: 5 },
        ],
        maxRetries: 2,
        timeoutMs: 15000,
        shadowTarget: null,
        abExperiment: null,
      },
      {
        id: 'pol_fastest',
        name: 'fastest-default',
        strategy: 'fastest',
        targets: [
          { provider: 'groq', model: 'openai/gpt-oss-20b', priority: 1 },
          { provider: 'gemini', model: 'gemini-3.5-flash-lite', priority: 2 },
          { provider: 'groq', model: 'openai/gpt-oss-120b', priority: 3 },
          { provider: 'openai', model: 'gpt-4o-mini', priority: 4 },
          { provider: 'anthropic', model: 'claude-3-5-haiku-latest', priority: 5 },
        ],
        maxRetries: 2,
        timeoutMs: 10000,
        shadowTarget: null,
        abExperiment: null,
      },
      {
        id: 'pol_best_quality',
        name: 'best-quality-default',
        strategy: 'best_quality',
        targets: [
          { provider: 'gemini', model: 'gemini-3.8-flash', priority: 1 },
          { provider: 'groq', model: 'openai/gpt-oss-120b', priority: 2 },
          { provider: 'openai', model: 'gpt-4o', priority: 3 },
          { provider: 'anthropic', model: 'claude-3-5-sonnet-latest', priority: 4 },
        ],
        maxRetries: 2,
        timeoutMs: 25000,
        shadowTarget: null,
        abExperiment: null,
      },
    ];
    const stmt = this.db.prepare(`
      INSERT INTO routing_policies (id, name, strategy, targets_json, max_retries, timeout_ms, shadow_target_json, ab_experiment_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const p of defaults) {
      stmt.run(
        p.id,
        p.name,
        p.strategy,
        JSON.stringify(p.targets),
        p.maxRetries,
        p.timeoutMs,
        p.shadowTarget ? JSON.stringify(p.shadowTarget) : null,
        p.abExperiment ? JSON.stringify(p.abExperiment) : null,
        now,
        now
      );
    }
  }

  public listRoutingPolicies(): RoutingPolicy[] {
    const rows = this.db.prepare('SELECT * FROM routing_policies ORDER BY created_at ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPolicy(r));
  }

  public getRoutingPolicyById(id: string): RoutingPolicy | null {
    const row = this.db.prepare('SELECT * FROM routing_policies WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPolicy(row) : null;
  }

  public getRoutingPolicyByStrategy(strategy: RoutingStrategy): RoutingPolicy | null {
    const row = this.db.prepare('SELECT * FROM routing_policies WHERE strategy = ? ORDER BY created_at ASC LIMIT 1').get(strategy) as Record<string, unknown> | undefined;
    return row ? this.mapPolicy(row) : null;
  }

  public upsertRoutingPolicy(policy: Omit<RoutingPolicy, 'createdAt' | 'updatedAt'>): RoutingPolicy {
    const now = new Date().toISOString();
    const existing = this.getRoutingPolicyById(policy.id);
    if (existing) {
      this.db
        .prepare(
          `UPDATE routing_policies SET name=?, strategy=?, targets_json=?, max_retries=?, timeout_ms=?, shadow_target_json=?, ab_experiment_json=?, updated_at=? WHERE id=?`
        )
        .run(
          policy.name,
          policy.strategy,
          JSON.stringify(policy.targets),
          policy.maxRetries,
          policy.timeoutMs,
          policy.shadowTarget ? JSON.stringify(policy.shadowTarget) : null,
          policy.abExperiment ? JSON.stringify(policy.abExperiment) : null,
          now,
          policy.id
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO routing_policies (id, name, strategy, targets_json, max_retries, timeout_ms, shadow_target_json, ab_experiment_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          policy.id,
          policy.name,
          policy.strategy,
          JSON.stringify(policy.targets),
          policy.maxRetries,
          policy.timeoutMs,
          policy.shadowTarget ? JSON.stringify(policy.shadowTarget) : null,
          policy.abExperiment ? JSON.stringify(policy.abExperiment) : null,
          now,
          now
        );
    }
    return this.getRoutingPolicyById(policy.id)!;
  }

  private mapPolicy(r: Record<string, unknown>): RoutingPolicy {
    return {
      id: String(r.id),
      name: String(r.name),
      strategy: r.strategy as RoutingStrategy,
      targets: JSON.parse(String(r.targets_json || '[]')),
      maxRetries: Number(r.max_retries ?? 2),
      timeoutMs: Number(r.timeout_ms ?? 15000),
      shadowTarget: r.shadow_target_json ? JSON.parse(String(r.shadow_target_json)) : null,
      abExperiment: r.ab_experiment_json ? JSON.parse(String(r.ab_experiment_json)) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // ---- Teams ----
  public createTeam(input: Partial<Team> & { name: string; slug?: string }): Team {
    const now = new Date().toISOString();
    const id = input.id ?? generateId('team');
    const baseSlug = (input.slug ?? input.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || id;
    let slug = baseSlug;
    let counter = 1;
    while (this.db.prepare('SELECT id FROM teams WHERE slug = ?').get(slug)) {
      slug = `${baseSlug}-${counter++}`;
    }
    const strategy: RoutingStrategy = input.routingStrategy ?? 'cheapest';
    const policyId = input.routingPolicyId ?? (strategy === 'fastest' ? 'pol_fastest' : strategy === 'best_quality' ? 'pol_best_quality' : 'pol_cheapest');

    this.db
      .prepare(
        `INSERT INTO teams (
          id, name, slug, routing_policy_id, routing_strategy, rpm_limit, budget_inr, budget_tokens,
          spent_inr, spent_tokens, blocked_topics_json, cache_enabled, cache_threshold, cache_ttl_seconds,
          shadow_enabled, shadow_provider, shadow_model, shadow_sample_rate,
          ab_enabled, ab_variant_a_model, ab_variant_b_model, ab_split_ratio,
          is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        slug,
        policyId,
        strategy,
        input.rpmLimit ?? 60,
        input.budgetInr ?? 500,
        input.budgetTokens ?? 1_000_000,
        input.spentInr ?? 0,
        input.spentTokens ?? 0,
        JSON.stringify(input.blockedTopics ?? []),
        input.cacheEnabled === false ? 0 : 1,
        input.cacheThreshold ?? 0.92,
        input.cacheTtlSeconds ?? 3600,
        input.shadowEnabled ? 1 : 0,
        input.shadowProvider ?? null,
        input.shadowModel ?? null,
        input.shadowSampleRate ?? 1.0,
        input.abEnabled ? 1 : 0,
        input.abVariantAModel ?? null,
        input.abVariantBModel ?? null,
        input.abSplitRatio ?? 0.5,
        input.isActive === false ? 0 : 1,
        now,
        now
      );
    return this.getTeamById(id)!;
  }

  public updateTeam(id: string, patch: Partial<Team>): Team | null {
    const existing = this.getTeamById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const strategy = patch.routingStrategy ?? existing.routingStrategy;
    const policyId =
      patch.routingPolicyId ??
      (patch.routingStrategy
        ? strategy === 'fastest'
          ? 'pol_fastest'
          : strategy === 'best_quality'
          ? 'pol_best_quality'
          : 'pol_cheapest'
        : existing.routingPolicyId);

    this.db
      .prepare(
        `UPDATE teams SET
          name=?, routing_policy_id=?, routing_strategy=?, rpm_limit=?, budget_inr=?, budget_tokens=?,
          blocked_topics_json=?, cache_enabled=?, cache_threshold=?, cache_ttl_seconds=?,
          shadow_enabled=?, shadow_provider=?, shadow_model=?, shadow_sample_rate=?,
          ab_enabled=?, ab_variant_a_model=?, ab_variant_b_model=?, ab_split_ratio=?,
          is_active=?, updated_at=?
         WHERE id=?`
      )
      .run(
        patch.name ?? existing.name,
        policyId,
        strategy,
        patch.rpmLimit ?? existing.rpmLimit,
        patch.budgetInr ?? existing.budgetInr,
        patch.budgetTokens ?? existing.budgetTokens,
        JSON.stringify(patch.blockedTopics ?? existing.blockedTopics),
        (patch.cacheEnabled ?? existing.cacheEnabled) ? 1 : 0,
        patch.cacheThreshold ?? existing.cacheThreshold,
        patch.cacheTtlSeconds ?? existing.cacheTtlSeconds,
        (patch.shadowEnabled ?? existing.shadowEnabled) ? 1 : 0,
        patch.shadowProvider !== undefined ? patch.shadowProvider : existing.shadowProvider,
        patch.shadowModel !== undefined ? patch.shadowModel : existing.shadowModel,
        patch.shadowSampleRate ?? existing.shadowSampleRate,
        (patch.abEnabled ?? existing.abEnabled) ? 1 : 0,
        patch.abVariantAModel !== undefined ? patch.abVariantAModel : existing.abVariantAModel,
        patch.abVariantBModel !== undefined ? patch.abVariantBModel : existing.abVariantBModel,
        patch.abSplitRatio ?? existing.abSplitRatio,
        (patch.isActive ?? existing.isActive) ? 1 : 0,
        now,
        id
      );
    return this.getTeamById(id);
  }

  public addTeamSpend(teamId: string, costInr: number, tokens: number): void {
    this.db
      .prepare(`UPDATE teams SET spent_inr = ROUND(spent_inr + ?, 6), spent_tokens = spent_tokens + ?, updated_at = ? WHERE id = ?`)
      .run(costInr, tokens, new Date().toISOString(), teamId);
  }

  public resetTeamSpend(teamId: string): void {
    this.db
      .prepare(`UPDATE teams SET spent_inr = 0, spent_tokens = 0, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), teamId);
  }

  public getTeamById(id: string): Team | null {
    const row = this.db.prepare('SELECT * FROM teams WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTeam(row) : null;
  }

  public getTeamBySlug(slug: string): Team | null {
    const row = this.db.prepare('SELECT * FROM teams WHERE slug = ?').get(slug) as Record<string, unknown> | undefined;
    return row ? this.mapTeam(row) : null;
  }

  public listTeams(): Team[] {
    const rows = this.db.prepare('SELECT * FROM teams ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTeam(r));
  }

  private mapTeam(r: Record<string, unknown>): Team {
    return {
      id: String(r.id),
      name: String(r.name),
      slug: String(r.slug),
      routingPolicyId: String(r.routing_policy_id),
      routingStrategy: (r.routing_strategy as RoutingStrategy) ?? 'cheapest',
      rpmLimit: Number(r.rpm_limit ?? 60),
      budgetInr: Number(r.budget_inr ?? 500),
      budgetTokens: Number(r.budget_tokens ?? 1_000_000),
      spentInr: Number(r.spent_inr ?? 0),
      spentTokens: Number(r.spent_tokens ?? 0),
      blockedTopics: JSON.parse(String(r.blocked_topics_json || '[]')),
      cacheEnabled: Number(r.cache_enabled) === 1,
      cacheThreshold: Number(r.cache_threshold ?? 0.92),
      cacheTtlSeconds: Number(r.cache_ttl_seconds ?? 3600),
      shadowEnabled: Number(r.shadow_enabled) === 1,
      shadowProvider: r.shadow_provider ? String(r.shadow_provider) : null,
      shadowModel: r.shadow_model ? String(r.shadow_model) : null,
      shadowSampleRate: Number(r.shadow_sample_rate ?? 1),
      abEnabled: Number(r.ab_enabled) === 1,
      abVariantAModel: r.ab_variant_a_model ? String(r.ab_variant_a_model) : null,
      abVariantBModel: r.ab_variant_b_model ? String(r.ab_variant_b_model) : null,
      abSplitRatio: Number(r.ab_split_ratio ?? 0.5),
      isActive: Number(r.is_active) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // ---- API Keys ----
  public createApiKey(input: {
    id?: string;
    teamId: string;
    name: string;
    keyPrefix: string;
    keyHash: string;
    rpmLimit?: number | null;
  }): ApiKey {
    const id = input.id ?? generateId('key');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO api_keys (id, team_id, name, key_prefix, key_hash, rpm_limit, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .run(id, input.teamId, input.name, input.keyPrefix, input.keyHash, input.rpmLimit ?? null, now);
    return this.getApiKeyById(id)!;
  }

  public getApiKeyById(id: string): ApiKey | null {
    const row = this.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapApiKey(row) : null;
  }

  public lookupAuthByKeyHash(keyHash: string): { key: ApiKey; team: Team } | null {
    const keyRow = this.db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(keyHash) as Record<string, unknown> | undefined;
    if (!keyRow) return null;
    const key = this.mapApiKey(keyRow);
    const team = this.getTeamById(key.teamId);
    if (!team) return null;
    return { key, team };
  }

  public listApiKeys(teamId?: string): ApiKey[] {
    const rows = teamId
      ? (this.db.prepare('SELECT * FROM api_keys WHERE team_id = ? ORDER BY created_at DESC').all(teamId) as Array<Record<string, unknown>>)
      : (this.db.prepare('SELECT * FROM api_keys ORDER BY created_at DESC').all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapApiKey(r));
  }

  public revokeApiKey(id: string): boolean {
    const res = this.db
      .prepare('UPDATE api_keys SET is_active = 0, revoked_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
    return Number(res.changes) > 0;
  }

  public touchApiKey(id: string): void {
    this.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  private mapApiKey(r: Record<string, unknown>): ApiKey {
    return {
      id: String(r.id),
      teamId: String(r.team_id),
      name: String(r.name),
      keyPrefix: String(r.key_prefix),
      keyHash: String(r.key_hash),
      rpmLimit: r.rpm_limit !== null && r.rpm_limit !== undefined ? Number(r.rpm_limit) : null,
      isActive: Number(r.is_active) === 1,
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
      createdAt: String(r.created_at),
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    };
  }

  // ---- Prompts & Versions ----
  public createPrompt(input: {
    slug: string;
    name: string;
    description?: string;
    teamId?: string | null;
    systemTemplate: string;
    userTemplate: string;
    modelHint?: string | null;
    notes?: string;
    createdBy?: string;
  }): { prompt: Prompt; version: PromptVersion } {
    const now = new Date().toISOString();
    const promptId = generateId('prm');
    this.db
      .prepare(
        `INSERT INTO prompts (id, slug, name, description, team_id, active_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(promptId, input.slug, input.name, input.description ?? '', input.teamId ?? null, now, now);
    const version = this.createPromptVersion(promptId, {
      systemTemplate: input.systemTemplate,
      userTemplate: input.userTemplate,
      modelHint: input.modelHint ?? null,
      notes: input.notes ?? 'Initial version',
      createdBy: input.createdBy ?? 'platform-admin',
    });
    return { prompt: this.getPromptById(promptId)!, version };
  }

  public createPromptVersion(
    promptId: string,
    input: {
      systemTemplate: string;
      userTemplate: string;
      modelHint?: string | null;
      notes?: string;
      createdBy?: string;
    }
  ): PromptVersion {
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(version), 0) as max_v FROM prompt_versions WHERE prompt_id = ?')
      .get(promptId) as { max_v: number };
    const nextVersion = Number(maxRow.max_v) + 1;
    const vars = extractTemplateVariables(`${input.systemTemplate}\n${input.userTemplate}`);
    const id = generateId('prmv');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO prompt_versions (id, prompt_id, version, system_template, user_template, variables_json, model_hint, notes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        promptId,
        nextVersion,
        input.systemTemplate,
        input.userTemplate,
        JSON.stringify(vars),
        input.modelHint ?? null,
        input.notes ?? '',
        input.createdBy ?? 'platform-admin',
        now
      );
    this.db.prepare('UPDATE prompts SET updated_at = ? WHERE id = ?').run(now, promptId);
    return this.getPromptVersion(promptId, nextVersion)!;
  }

  public promotePromptVersion(slugOrId: string, version: number): Prompt | null {
    const prompt = this.getPromptBySlug(slugOrId) ?? this.getPromptById(slugOrId);
    if (!prompt) return null;
    const pv = this.getPromptVersion(prompt.id, version);
    if (!pv) return null;
    this.db
      .prepare('UPDATE prompts SET active_version = ?, updated_at = ? WHERE id = ?')
      .run(version, new Date().toISOString(), prompt.id);
    return this.getPromptById(prompt.id);
  }

  public listPrompts(): Array<Prompt & { versions: PromptVersion[] }> {
    const rows = this.db.prepare('SELECT * FROM prompts ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const p = this.mapPrompt(r);
      return { ...p, versions: this.listPromptVersions(p.id) };
    });
  }

  public getPromptById(id: string): Prompt | null {
    const row = this.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPrompt(row) : null;
  }

  public getPromptBySlug(slug: string): Prompt | null {
    const row = this.db.prepare('SELECT * FROM prompts WHERE slug = ?').get(slug) as Record<string, unknown> | undefined;
    return row ? this.mapPrompt(row) : null;
  }

  public listPromptVersions(promptId: string): PromptVersion[] {
    const rows = this.db
      .prepare('SELECT * FROM prompt_versions WHERE prompt_id = ? ORDER BY version DESC')
      .all(promptId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPromptVersion(r));
  }

  public getPromptVersion(promptId: string, version: number): PromptVersion | null {
    const row = this.db
      .prepare('SELECT * FROM prompt_versions WHERE prompt_id = ? AND version = ?')
      .get(promptId, version) as Record<string, unknown> | undefined;
    return row ? this.mapPromptVersion(row) : null;
  }

  public resolvePrompt(slug: string, versionRef?: string | number): { prompt: Prompt; version: PromptVersion } | null {
    const prompt = this.getPromptBySlug(slug);
    if (!prompt) return null;
    const vNum =
      versionRef === undefined || versionRef === null || versionRef === 'active' || versionRef === 'latest'
        ? prompt.activeVersion
        : Number(String(versionRef).replace(/^v/i, ''));
    const version = this.getPromptVersion(prompt.id, vNum);
    if (!version) return null;
    return { prompt, version };
  }

  private mapPrompt(r: Record<string, unknown>): Prompt {
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: String(r.description ?? ''),
      teamId: r.team_id ? String(r.team_id) : null,
      activeVersion: Number(r.active_version ?? 1),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapPromptVersion(r: Record<string, unknown>): PromptVersion {
    return {
      id: String(r.id),
      promptId: String(r.prompt_id),
      version: Number(r.version),
      systemTemplate: String(r.system_template),
      userTemplate: String(r.user_template),
      variables: JSON.parse(String(r.variables_json || '[]')),
      modelHint: r.model_hint ? String(r.model_hint) : null,
      notes: String(r.notes ?? ''),
      createdBy: String(r.created_by ?? 'platform-admin'),
      createdAt: String(r.created_at),
    };
  }

  // ---- Eval Datasets & Runs ----
  public createEvalDataset(input: {
    name: string;
    description?: string;
    items: Array<{
      inputVars: Record<string, string>;
      expectedContains?: string[];
      expectedRegex?: string | null;
      expectedJsonKeys?: string[];
      label?: string;
    }>;
  }): EvalDataset & { items: EvalDatasetItem[] } {
    const id = generateId('ds');
    const now = new Date().toISOString();
    this.db
      .prepare('INSERT INTO eval_datasets (id, name, description, created_at) VALUES (?, ?, ?, ?)')
      .run(id, input.name, input.description ?? '', now);
    const itemStmt = this.db.prepare(
      `INSERT INTO eval_dataset_items (id, dataset_id, input_vars_json, expected_contains_json, expected_regex, expected_json_keys_json, label)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const item of input.items) {
      itemStmt.run(
        generateId('dsi'),
        id,
        JSON.stringify(item.inputVars),
        JSON.stringify(item.expectedContains ?? []),
        item.expectedRegex ?? null,
        JSON.stringify(item.expectedJsonKeys ?? []),
        item.label ?? ''
      );
    }
    return this.getEvalDataset(id)!;
  }

  public getEvalDataset(id: string): (EvalDataset & { items: EvalDatasetItem[] }) | null {
    const row = this.db.prepare('SELECT * FROM eval_datasets WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const itemRows = this.db.prepare('SELECT * FROM eval_dataset_items WHERE dataset_id = ?').all(id) as Array<Record<string, unknown>>;
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description ?? ''),
      createdAt: String(row.created_at),
      items: itemRows.map((i) => ({
        id: String(i.id),
        datasetId: String(i.dataset_id),
        inputVars: JSON.parse(String(i.input_vars_json || '{}')),
        expectedContains: JSON.parse(String(i.expected_contains_json || '[]')),
        expectedRegex: i.expected_regex ? String(i.expected_regex) : null,
        expectedJsonKeys: JSON.parse(String(i.expected_json_keys_json || '[]')),
        label: String(i.label ?? ''),
      })),
    };
  }

  public listEvalDatasets(): Array<EvalDataset & { itemCount: number }> {
    const rows = this.db
      .prepare(
        `SELECT d.*, COUNT(i.id) as item_count
         FROM eval_datasets d LEFT JOIN eval_dataset_items i ON d.id = i.dataset_id
         GROUP BY d.id ORDER BY d.created_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      createdAt: String(r.created_at),
      itemCount: Number(r.item_count ?? 0),
    }));
  }

  public createEvalRun(input: { name: string; datasetId: string; variants: EvalRunVariant[] }): EvalRun {
    const id = generateId('eval');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO eval_runs (id, name, dataset_id, status, variants_json, summary_json, created_at)
         VALUES (?, ?, ?, 'queued', ?, '[]', ?)`
      )
      .run(id, input.name, input.datasetId, JSON.stringify(input.variants), now);
    return this.getEvalRun(id)!;
  }

  public getEvalRun(id: string): EvalRun | null {
    const row = this.db.prepare('SELECT * FROM eval_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapEvalRun(row) : null;
  }

  public listEvalRuns(): EvalRun[] {
    const rows = this.db.prepare('SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT 50').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEvalRun(r));
  }

  public claimNextQueuedEvalRun(): EvalRun | null {
    const row = this.db
      .prepare(`SELECT * FROM eval_runs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;
    const now = new Date().toISOString();
    const res = this.db
      .prepare(`UPDATE eval_runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'`)
      .run(now, String(row.id));
    if (Number(res.changes) === 0) return null;
    return this.getEvalRun(String(row.id));
  }

  public completeEvalRun(runId: string, summary: EvalVariantSummary[]): void {
    this.db
      .prepare(`UPDATE eval_runs SET status = 'completed', summary_json = ?, completed_at = ? WHERE id = ?`)
      .run(JSON.stringify(summary), new Date().toISOString(), runId);
  }

  public failEvalRun(runId: string, message: string): void {
    this.db
      .prepare(`UPDATE eval_runs SET status = 'failed', error_message = ?, completed_at = ? WHERE id = ?`)
      .run(message, new Date().toISOString(), runId);
  }

  public insertEvalResult(result: Omit<EvalResult, 'id' | 'createdAt'>): void {
    this.db
      .prepare(
        `INSERT INTO eval_results (
          id, run_id, item_id, variant_key, prompt_slug, prompt_version, model, provider,
          rendered_prompt, output, passed, score, reason, latency_ms, tokens, cost_inr, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        generateId('evr'),
        result.runId,
        result.itemId,
        result.variantKey,
        result.promptSlug,
        result.promptVersion,
        result.model,
        result.provider,
        result.renderedPrompt,
        result.output,
        result.passed ? 1 : 0,
        result.score,
        result.reason,
        result.latencyMs,
        result.tokens,
        result.costInr,
        new Date().toISOString()
      );
  }

  public getEvalResults(runId: string): EvalResult[] {
    const rows = this.db
      .prepare('SELECT * FROM eval_results WHERE run_id = ? ORDER BY created_at ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      runId: String(r.run_id),
      itemId: String(r.item_id),
      variantKey: String(r.variant_key),
      promptSlug: String(r.prompt_slug),
      promptVersion: Number(r.prompt_version),
      model: String(r.model),
      provider: String(r.provider),
      renderedPrompt: String(r.rendered_prompt),
      output: String(r.output),
      passed: Number(r.passed) === 1,
      score: Number(r.score),
      reason: String(r.reason),
      latencyMs: Number(r.latency_ms),
      tokens: Number(r.tokens),
      costInr: Number(r.cost_inr),
      createdAt: String(r.created_at),
    }));
  }

  private mapEvalRun(r: Record<string, unknown>): EvalRun {
    return {
      id: String(r.id),
      name: String(r.name),
      datasetId: String(r.dataset_id),
      status: r.status as EvalRun['status'],
      variants: JSON.parse(String(r.variants_json || '[]')),
      summary: JSON.parse(String(r.summary_json || '[]')),
      errorMessage: r.error_message ? String(r.error_message) : null,
      createdAt: String(r.created_at),
      startedAt: r.started_at ? String(r.started_at) : null,
      completedAt: r.completed_at ? String(r.completed_at) : null,
    };
  }

  // ---- Trace Queue (local Redis Streams equivalent) ----
  public enqueueTrace(event: TraceEvent): void {
    this.db
      .prepare(`INSERT INTO trace_queue (payload_json, status, attempts, created_at) VALUES (?, 'pending', 0, ?)`)
      .run(JSON.stringify(event), new Date().toISOString());
  }

  public dequeueTraces(batchSize = 50): QueuedTraceMessage[] {
    const rows = this.db
      .prepare(`SELECT id, payload_json, attempts, created_at FROM trace_queue WHERE status = 'pending' ORDER BY id ASC LIMIT ?`)
      .all(batchSize) as Array<{ id: number; payload_json: string; attempts: number; created_at: string }>;
    return rows.map((r) => ({
      id: Number(r.id),
      event: JSON.parse(r.payload_json) as TraceEvent,
      attempts: Number(r.attempts),
      createdAt: String(r.created_at),
    }));
  }

  public ackTraces(ids: number[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(',');
    this.db
      .prepare(`UPDATE trace_queue SET status = 'done', processed_at = ? WHERE id IN (${placeholders})`)
      .run(new Date().toISOString(), ...ids);
  }

  public failQueueTrace(id: number, errMsg: string): void {
    this.db
      .prepare(
        `UPDATE trace_queue SET attempts = attempts + 1, last_error = ?, status = CASE WHEN attempts + 1 >= 5 THEN 'dead_letter' ELSE 'pending' END WHERE id = ?`
      )
      .run(errMsg, id);
  }

  public getQueueStats(): { pending: number; done: number; deadLetter: number } {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) as c FROM trace_queue GROUP BY status')
      .all() as Array<{ status: string; c: number }>;
    const map = new Map(rows.map((r) => [r.status, Number(r.c)]));
    return {
      pending: map.get('pending') ?? 0,
      done: map.get('done') ?? 0,
      deadLetter: map.get('dead_letter') ?? 0,
    };
  }

  // ---- Traces ----
  public insertTrace(t: TraceEvent): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO traces (
          id, request_id, team_id, team_name, api_key_id, route, routing_strategy,
          requested_model, provider, model, prompt_slug, prompt_version, ab_variant,
          is_stream, has_tools, status_code, error_type, error_message,
          prompt_tokens, completion_tokens, total_tokens, cost_inr,
          total_latency_ms, provider_latency_ms, gateway_overhead_ms, ttft_ms,
          cache_hit, cache_similarity, fallback_used, fallback_chain_json, retry_count,
          chaos_triggered, chaos_target, pii_redacted_count, pii_types_json,
          blocked_topic, schema_validated, schema_repaired,
          redacted_prompt_preview, redacted_response_preview, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        t.id,
        t.requestId,
        t.teamId,
        t.teamName,
        t.apiKeyId,
        t.route,
        t.routingStrategy,
        t.requestedModel,
        t.provider,
        t.model,
        t.promptSlug,
        t.promptVersion,
        t.abVariant,
        t.isStream ? 1 : 0,
        t.hasTools ? 1 : 0,
        t.statusCode,
        t.errorType,
        t.errorMessage,
        t.promptTokens,
        t.completionTokens,
        t.totalTokens,
        t.costInr,
        t.totalLatencyMs,
        t.providerLatencyMs,
        t.gatewayOverheadMs,
        t.ttftMs,
        t.cacheHit ? 1 : 0,
        t.cacheSimilarity,
        t.fallbackUsed ? 1 : 0,
        JSON.stringify(t.fallbackChain),
        t.retryCount,
        t.chaosTriggered ? 1 : 0,
        t.chaosTarget,
        t.piiRedactedCount,
        JSON.stringify(t.piiTypes),
        t.blockedTopic,
        t.schemaValidated ? 1 : 0,
        t.schemaRepaired ? 1 : 0,
        t.redactedPromptPreview,
        t.redactedResponsePreview,
        JSON.stringify(t.metadata ?? {}),
        t.createdAt
      );
  }

  public listTraces(filters?: {
    teamId?: string;
    provider?: string;
    status?: 'ok' | 'error';
    cacheHit?: boolean;
    fallbackUsed?: boolean;
    limit?: number;
    offset?: number;
  }): TraceEvent[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filters?.teamId) {
      clauses.push('team_id = ?');
      params.push(filters.teamId);
    }
    if (filters?.provider) {
      clauses.push('provider = ?');
      params.push(filters.provider);
    }
    if (filters?.status === 'ok') {
      clauses.push('status_code < 400');
    } else if (filters?.status === 'error') {
      clauses.push('status_code >= 400');
    }
    if (filters?.cacheHit !== undefined) {
      clauses.push('cache_hit = ?');
      params.push(filters.cacheHit ? 1 : 0);
    }
    if (filters?.fallbackUsed !== undefined) {
      clauses.push('fallback_used = ?');
      params.push(filters.fallbackUsed ? 1 : 0);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(filters?.limit ?? 100, 500);
    const offset = filters?.offset ?? 0;
    const rows = this.db
      .prepare(`SELECT * FROM traces ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTrace(r));
  }

  private mapTrace(r: Record<string, unknown>): TraceEvent {
    return {
      id: String(r.id),
      requestId: String(r.request_id),
      teamId: String(r.team_id),
      teamName: String(r.team_name),
      apiKeyId: String(r.api_key_id),
      route: String(r.route),
      routingStrategy: r.routing_strategy as RoutingStrategy,
      requestedModel: String(r.requested_model),
      provider: String(r.provider),
      model: String(r.model),
      promptSlug: r.prompt_slug ? String(r.prompt_slug) : null,
      promptVersion: r.prompt_version !== null && r.prompt_version !== undefined ? Number(r.prompt_version) : null,
      abVariant: r.ab_variant ? String(r.ab_variant) : null,
      isStream: Number(r.is_stream) === 1,
      hasTools: Number(r.has_tools) === 1,
      statusCode: Number(r.status_code),
      errorType: r.error_type ? String(r.error_type) : null,
      errorMessage: r.error_message ? String(r.error_message) : null,
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      totalTokens: Number(r.total_tokens),
      costInr: Number(r.cost_inr),
      totalLatencyMs: Number(r.total_latency_ms),
      providerLatencyMs: Number(r.provider_latency_ms),
      gatewayOverheadMs: Number(r.gateway_overhead_ms),
      ttftMs: r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null,
      cacheHit: Number(r.cache_hit) === 1,
      cacheSimilarity: r.cache_similarity !== null && r.cache_similarity !== undefined ? Number(r.cache_similarity) : null,
      fallbackUsed: Number(r.fallback_used) === 1,
      fallbackChain: JSON.parse(String(r.fallback_chain_json || '[]')),
      retryCount: Number(r.retry_count),
      chaosTriggered: Number(r.chaos_triggered) === 1,
      chaosTarget: r.chaos_target ? String(r.chaos_target) : null,
      piiRedactedCount: Number(r.pii_redacted_count),
      piiTypes: JSON.parse(String(r.pii_types_json || '[]')),
      blockedTopic: r.blocked_topic ? String(r.blocked_topic) : null,
      schemaValidated: Number(r.schema_validated) === 1,
      schemaRepaired: Number(r.schema_repaired) === 1,
      redactedPromptPreview: String(r.redacted_prompt_preview ?? ''),
      redactedResponsePreview: String(r.redacted_response_preview ?? ''),
      metadata: JSON.parse(String(r.metadata_json || '{}')),
      createdAt: String(r.created_at),
    };
  }

  // ---- Semantic Cache ----
  public lookupSemanticCache(params: {
    teamId: string;
    modelScope: string;
    exactHash: string;
    embedding: number[];
    entitySignature: string[];
    threshold: number;
  }): SemanticCacheLookupResult {
    const nowIso = new Date().toISOString();

    // 1. Fast exact-hash check scoped by teamId + modelScope
    const exact = this.db
      .prepare(
        `SELECT id, response_json, provider, model FROM semantic_cache
         WHERE team_id = ? AND model_scope = ? AND exact_hash = ? AND expires_at > ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(params.teamId, params.modelScope, params.exactHash, nowIso) as
      | { id: string; response_json: string; provider: string; model: string }
      | undefined;

    if (exact) {
      this.db.prepare('UPDATE semantic_cache SET hits = hits + 1 WHERE id = ?').run(exact.id);
      return {
        hit: true,
        responseJson: exact.response_json,
        similarity: 1.0,
        cacheKeyId: exact.id,
        provider: exact.provider,
        model: exact.model,
      };
    }

    // 2. Vector similarity scan (isolated per teamId!) with entity conflict guard
    const candidates = this.db
      .prepare(
        `SELECT id, entity_signature_json, embedding_json, response_json, provider, model
         FROM semantic_cache
         WHERE team_id = ? AND model_scope = ? AND expires_at > ?
         ORDER BY created_at DESC LIMIT 200`
      )
      .all(params.teamId, params.modelScope, nowIso) as Array<{
      id: string;
      entity_signature_json: string;
      embedding_json: string;
      response_json: string;
      provider: string;
      model: string;
    }>;

    let best: { score: number; row: (typeof candidates)[number] } | null = null;
    for (const row of candidates) {
      const candidateSig = JSON.parse(row.entity_signature_json || '[]') as string[];
      // Hard anti-wrong-answer guard: never match if order IDs, amounts, numbers, or negations differ!
      if (hasEntityConflict(params.entitySignature, candidateSig)) continue;
      const emb = JSON.parse(row.embedding_json) as number[];
      const sim = cosineSimilarity(params.embedding, emb);
      if (sim >= params.threshold && (!best || sim > best.score)) {
        best = { score: sim, row };
      }
    }

    if (best) {
      this.db.prepare('UPDATE semantic_cache SET hits = hits + 1 WHERE id = ?').run(best.row.id);
      return {
        hit: true,
        responseJson: best.row.response_json,
        similarity: Number(best.score.toFixed(4)),
        cacheKeyId: best.row.id,
        provider: best.row.provider,
        model: best.row.model,
      };
    }
    return { hit: false };
  }

  public storeSemanticCache(params: {
    teamId: string;
    modelScope: string;
    exactHash: string;
    entitySignature: string[];
    normalizedPrompt: string;
    embedding: number[];
    responseJson: string;
    provider: string;
    model: string;
    ttlSeconds: number;
  }): void {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + params.ttlSeconds * 1000).toISOString();
    this.db
      .prepare(
        `INSERT INTO semantic_cache (
          id, team_id, model_scope, exact_hash, entity_signature_json, normalized_prompt,
          embedding_json, response_json, provider, model, hits, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        generateId('sc'),
        params.teamId,
        params.modelScope,
        params.exactHash,
        JSON.stringify(params.entitySignature),
        params.normalizedPrompt.slice(0, 500),
        JSON.stringify(params.embedding),
        params.responseJson,
        params.provider,
        params.model,
        expiresAt,
        now.toISOString()
      );
  }

  public getSemanticCacheStats(): { entries: number; totalHits: number; byTeam: Array<{ teamId: string; entries: number; hits: number }> } {
    const nowIso = new Date().toISOString();
    const rows = this.db
      .prepare(
        `SELECT team_id, COUNT(*) as entries, COALESCE(SUM(hits), 0) as hits
         FROM semantic_cache WHERE expires_at > ? GROUP BY team_id`
      )
      .all(nowIso) as Array<{ team_id: string; entries: number; hits: number }>;
    let entries = 0;
    let totalHits = 0;
    const byTeam = rows.map((r) => {
      entries += Number(r.entries);
      totalHits += Number(r.hits);
      return { teamId: r.team_id, entries: Number(r.entries), hits: Number(r.hits) };
    });
    return { entries, totalHits, byTeam };
  }

  public clearSemanticCache(teamId?: string): number {
    const res = teamId
      ? this.db.prepare('DELETE FROM semantic_cache WHERE team_id = ?').run(teamId)
      : this.db.prepare('DELETE FROM semantic_cache').run();
    return Number(res.changes);
  }

  // ---- Shadow Comparisons ----
  public insertShadowComparison(s: Omit<ShadowComparison, 'id' | 'createdAt'>): void {
    this.db
      .prepare(
        `INSERT INTO shadow_comparisons (
          id, trace_id, team_id, primary_provider, primary_model, primary_latency_ms, primary_cost_inr, primary_output_preview,
          shadow_provider, shadow_model, shadow_latency_ms, shadow_cost_inr, shadow_output_preview,
          similarity_score, shadow_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        generateId('shd'),
        s.traceId,
        s.teamId,
        s.primaryProvider,
        s.primaryModel,
        s.primaryLatencyMs,
        s.primaryCostInr,
        s.primaryOutputPreview,
        s.shadowProvider,
        s.shadowModel,
        s.shadowLatencyMs,
        s.shadowCostInr,
        s.shadowOutputPreview,
        s.similarityScore,
        s.shadowError,
        new Date().toISOString()
      );
  }

  public listShadowComparisons(limit = 50): ShadowComparison[] {
    const rows = this.db
      .prepare('SELECT * FROM shadow_comparisons ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      traceId: String(r.trace_id),
      teamId: String(r.team_id),
      primaryProvider: String(r.primary_provider),
      primaryModel: String(r.primary_model),
      primaryLatencyMs: Number(r.primary_latency_ms),
      primaryCostInr: Number(r.primary_cost_inr),
      primaryOutputPreview: String(r.primary_output_preview),
      shadowProvider: String(r.shadow_provider),
      shadowModel: String(r.shadow_model),
      shadowLatencyMs: Number(r.shadow_latency_ms),
      shadowCostInr: Number(r.shadow_cost_inr),
      shadowOutputPreview: String(r.shadow_output_preview),
      similarityScore: Number(r.similarity_score),
      shadowError: r.shadow_error ? String(r.shadow_error) : null,
      createdAt: String(r.created_at),
    }));
  }

  // ---- Provider Circuit Breaker Snapshots ----
  public upsertProviderHealth(snap: CircuitBreakerSnapshot): void {
    this.db
      .prepare(
        `INSERT INTO provider_health (
          provider, state, consecutive_failures, consecutive_successes, total_requests, total_failures,
          last_failure_at, opened_at, next_attempt_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET
          state=excluded.state,
          consecutive_failures=excluded.consecutive_failures,
          consecutive_successes=excluded.consecutive_successes,
          total_requests=excluded.total_requests,
          total_failures=excluded.total_failures,
          last_failure_at=excluded.last_failure_at,
          opened_at=excluded.opened_at,
          next_attempt_at=excluded.next_attempt_at,
          updated_at=excluded.updated_at`
      )
      .run(
        snap.provider,
        snap.state,
        snap.consecutiveFailures,
        snap.consecutiveSuccesses,
        snap.totalRequests,
        snap.totalFailures,
        snap.lastFailureAt,
        snap.openedAt,
        snap.nextAttemptAt,
        snap.updatedAt
      );
  }

  public listProviderHealth(): CircuitBreakerSnapshot[] {
    const rows = this.db.prepare('SELECT * FROM provider_health ORDER BY provider ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      provider: String(r.provider),
      state: r.state as CircuitBreakerSnapshot['state'],
      consecutiveFailures: Number(r.consecutive_failures),
      consecutiveSuccesses: Number(r.consecutive_successes),
      totalRequests: Number(r.total_requests),
      totalFailures: Number(r.total_failures),
      lastFailureAt: r.last_failure_at ? String(r.last_failure_at) : null,
      openedAt: r.opened_at ? String(r.opened_at) : null,
      nextAttemptAt: r.next_attempt_at ? String(r.next_attempt_at) : null,
      updatedAt: String(r.updated_at),
    }));
  }

  // ---- Analytics ----
  public getAnalytics(windowHours = 24): AnalyticsSummary {
    const sinceIso = new Date(Date.now() - windowHours * 3600_000).toISOString();
    const rows = this.db
      .prepare('SELECT * FROM traces WHERE created_at >= ? ORDER BY created_at ASC')
      .all(sinceIso) as Array<Record<string, unknown>>;
    const teams = this.listTeams();
    const teamBudgetMap = new Map(teams.map((t) => [t.id, t]));

    const latencies: number[] = [];
    const overheads: number[] = [];
    let errorCount = 0;
    let cacheHits = 0;
    let fallbackCount = 0;
    let piiRedactedTotal = 0;
    let totalTokens = 0;
    let totalCostInr = 0;

    const teamAgg = new Map<string, { teamId: string; teamName: string; requests: number; errors: number; tokens: number; costInr: number }>();
    const provAgg = new Map<string, { provider: string; requests: number; errors: number; latencies: number[]; costInr: number; tokens: number }>();
    const abAgg = new Map<string, { variant: string; requests: number; errors: number; latencies: number[]; costInr: number; tokens: number }>();
    const bucketAgg = new Map<string, { bucket: string; requests: number; errors: number; cacheHits: number; costInr: number; latencySum: number }>();

    for (const r of rows) {
      const status = Number(r.status_code);
      const isErr = status >= 400;
      const lat = Number(r.total_latency_ms);
      const ov = Number(r.gateway_overhead_ms);
      const tok = Number(r.total_tokens);
      const cost = Number(r.cost_inr);
      const isCache = Number(r.cache_hit) === 1;
      const isFb = Number(r.fallback_used) === 1;
      const pii = Number(r.pii_redacted_count);

      latencies.push(lat);
      overheads.push(ov);
      if (isErr) errorCount++;
      if (isCache) cacheHits++;
      if (isFb) fallbackCount++;
      piiRedactedTotal += pii;
      totalTokens += tok;
      totalCostInr += cost;

      const tId = String(r.team_id);
      const tEntry = teamAgg.get(tId) ?? { teamId: tId, teamName: String(r.team_name), requests: 0, errors: 0, tokens: 0, costInr: 0 };
      tEntry.requests++;
      if (isErr) tEntry.errors++;
      tEntry.tokens += tok;
      tEntry.costInr += cost;
      teamAgg.set(tId, tEntry);

      const prov = String(r.provider);
      const pEntry = provAgg.get(prov) ?? { provider: prov, requests: 0, errors: 0, latencies: [], costInr: 0, tokens: 0 };
      pEntry.requests++;
      if (isErr) pEntry.errors++;
      pEntry.latencies.push(lat);
      pEntry.costInr += cost;
      pEntry.tokens += tok;
      provAgg.set(prov, pEntry);

      if (r.ab_variant) {
        const v = String(r.ab_variant);
        const abEntry = abAgg.get(v) ?? { variant: v, requests: 0, errors: 0, latencies: [], costInr: 0, tokens: 0 };
        abEntry.requests++;
        if (isErr) abEntry.errors++;
        abEntry.latencies.push(lat);
        abEntry.costInr += cost;
        abEntry.tokens += tok;
        abAgg.set(v, abEntry);
      }

      const bucketKey = String(r.created_at).slice(0, 13) + ':00Z';
      const bEntry = bucketAgg.get(bucketKey) ?? { bucket: bucketKey, requests: 0, errors: 0, cacheHits: 0, costInr: 0, latencySum: 0 };
      bEntry.requests++;
      if (isErr) bEntry.errors++;
      if (isCache) bEntry.cacheHits++;
      bEntry.costInr += cost;
      bEntry.latencySum += lat;
      bucketAgg.set(bucketKey, bEntry);
    }

    latencies.sort((a, b) => a - b);
    overheads.sort((a, b) => a - b);
    const totalRequests = rows.length;

    return {
      windowHours,
      totalRequests,
      errorCount,
      errorRate: totalRequests ? Number(((errorCount / totalRequests) * 100).toFixed(2)) : 0,
      cacheHits,
      cacheHitRate: totalRequests ? Number(((cacheHits / totalRequests) * 100).toFixed(2)) : 0,
      fallbackCount,
      fallbackRate: totalRequests ? Number(((fallbackCount / totalRequests) * 100).toFixed(2)) : 0,
      piiRedactedTotal,
      totalTokens,
      totalCostInr: Number(totalCostInr.toFixed(4)),
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      p99LatencyMs: percentile(latencies, 99),
      avgOverheadMs: overheads.length ? Number((overheads.reduce((a, b) => a + b, 0) / overheads.length).toFixed(2)) : 0,
      p95OverheadMs: percentile(overheads, 95),
      spendByTeam: Array.from(teamAgg.values())
        .map((t) => ({
          teamId: t.teamId,
          teamName: teamBudgetMap.get(t.teamId)?.name ?? t.teamName,
          requests: t.requests,
          tokens: t.tokens,
          costInr: Number(t.costInr.toFixed(4)),
          budgetInr: teamBudgetMap.get(t.teamId)?.budgetInr ?? 0,
          errorRate: t.requests ? Number(((t.errors / t.requests) * 100).toFixed(2)) : 0,
        }))
        .sort((a, b) => b.costInr - a.costInr),
      byProvider: Array.from(provAgg.values())
        .map((p) => {
          const sorted = p.latencies.slice().sort((a, b) => a - b);
          return {
            provider: p.provider,
            requests: p.requests,
            errorCount: p.errors,
            avgLatencyMs: sorted.length ? Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)) : 0,
            p95LatencyMs: percentile(sorted, 95),
            costInr: Number(p.costInr.toFixed(4)),
            tokens: p.tokens,
          };
        })
        .sort((a, b) => b.requests - a.requests),
      byAbVariant: Array.from(abAgg.values()).map((v) => ({
        variant: v.variant,
        requests: v.requests,
        errorRate: v.requests ? Number(((v.errors / v.requests) * 100).toFixed(2)) : 0,
        avgLatencyMs: v.latencies.length ? Number((v.latencies.reduce((a, b) => a + b, 0) / v.latencies.length).toFixed(2)) : 0,
        avgCostInr: v.requests ? Number((v.costInr / v.requests).toFixed(6)) : 0,
        avgTokens: v.requests ? Math.round(v.tokens / v.requests) : 0,
      })),
      timeseries: Array.from(bucketAgg.values()).map((b) => ({
        bucket: b.bucket,
        requests: b.requests,
        errors: b.errors,
        cacheHits: b.cacheHits,
        costInr: Number(b.costInr.toFixed(4)),
        avgLatencyMs: b.requests ? Number((b.latencySum / b.requests).toFixed(2)) : 0,
      })),
    };
  }

  public close(): void {
    this.db.close();
  }
}

export function extractTemplateVariables(template: string): string[] {
  const vars = new Set<string>();
  const matches = template.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g);
  for (const m of matches) vars.add(m[1]);
  return Array.from(vars);
}

export function renderTemplate(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
    return variables[key] !== undefined ? String(variables[key]) : `{{${key}}}`;
  });
}
