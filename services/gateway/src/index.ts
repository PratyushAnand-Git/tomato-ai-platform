import crypto from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import {
  MODEL_CATALOG,
  TomatoDatabase,
  calculateCostInr,
  computeEmbedding,
  createTraceQueue,
  extractEntitySignature,
  generateApiKey,
  generateId,
  hashApiKey,
  loadConfig,
  renderTemplate,
  type ApiKey,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatMessage,
  type RoutingStrategy,
  type Team,
  type TraceEvent,
} from '@tomato/shared';
import {
  buildSchemaRepairMessages,
  checkBlockedTopics,
  redactMessages,
  redactPii,
  validateJsonAgainstSchema,
} from '@tomato/guardrails';
import { ProviderError, buildProviderRegistry } from '@tomato/providers';
import { CircuitBreakerRegistry } from './circuit-breaker.js';
import { SlidingWindowRateLimiter } from './rate-limiter.js';
import { buildRoutePlan, parseChaosHeader } from './router.js';
import { dispatchShadowRequest } from './shadow.js';

const config = loadConfig();
const db = new TomatoDatabase(config.sqlitePath);
db.ensureDefaultPolicies();

const traceQueue = createTraceQueue({
  backend: config.queueBackend,
  db,
  redisUrl: config.redisUrl,
});

const providers = buildProviderRegistry(config);
const rateLimiter = new SlidingWindowRateLimiter();
const circuitBreaker = new CircuitBreakerRegistry({
  failureThreshold: config.circuitBreakerFailureThreshold,
  cooldownMs: config.circuitBreakerCooldownMs,
  halfOpenSuccessThreshold: config.circuitBreakerHalfOpenSuccessThreshold,
  onStateChange: (snap) => {
    db.upsertProviderHealth(snap);
  },
});

// Initialize provider health rows so Control Plane & MCP see all providers immediately
for (const name of providers.keys()) {
  db.upsertProviderHealth(circuitBreaker.snapshot(name));
}

// Fast L1 auth cache (2s TTL) to avoid redundant SQLite reads during high-concurrency streaming
const AUTH_CACHE_TTL_MS = 2000;
const authCache = new Map<string, { key: ApiKey; team: Team; expiresAt: number }>();

function lookupAuth(rawKey: string): { key: ApiKey; team: Team } | null {
  const keyHash = hashApiKey(rawKey);
  const cached = authCache.get(keyHash);
  if (cached && cached.expiresAt > Date.now()) {
    return { key: cached.key, team: cached.team };
  }
  const found = db.lookupAuthByKeyHash(keyHash);
  if (!found) return null;
  authCache.set(keyHash, { ...found, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
  return found;
}

function invalidateAuthCacheForTeam(teamId: string): void {
  for (const [h, entry] of authCache.entries()) {
    if (entry.team.id === teamId) authCache.delete(h);
  }
}

// Live metrics counters for /metrics
const metrics = {
  requestsTotal: 0,
  errorsTotal: 0,
  cacheHitsTotal: 0,
  cacheMissesTotal: 0,
  fallbacksTotal: 0,
  piiRedactionsTotal: 0,
  blockedTopicsTotal: 0,
  schemaRepairsTotal: 0,
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function extractMessagesText(messages: ChatMessage[]): string {
  return messages
    .map((m) => {
      if (typeof m.content === 'string') return `${m.role}: ${m.content}`;
      if (Array.isArray(m.content)) {
        return `${m.role}: ${m.content.map((p) => p.text ?? '').join(' ')}`;
      }
      return '';
    })
    .join('\n');
}

function getLastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') {
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) return m.content.map((p) => p.text ?? '').join(' ');
    }
  }
  return '';
}

function openAiError(
  reply: FastifyReply,
  status: number,
  message: string,
  type: string,
  code: string
): FastifyReply {
  return reply.code(status).send({
    error: { message, type, code, param: null },
  });
}

function sendTrace(event: TraceEvent): void {
  // Always ensure trace preview fields are double-scrubbed for zero PII leakage
  event.redactedPromptPreview = redactPii(event.redactedPromptPreview).text.slice(0, 400);
  event.redactedResponsePreview = redactPii(event.redactedResponsePreview).text.slice(0, 400);
  traceQueue.enqueueFireAndForget(event);
}

const app = Fastify({ logger: false, bodyLimit: 5 * 1024 * 1024 });
await app.register(cors, { origin: true });

// ---- Health & Metrics ----
app.get('/health', async () => ({
  status: 'ok',
  service: 'gateway',
  providers: Array.from(providers.keys()),
  mockMode: Array.from(providers.values()).some((p) => p.isMock),
  evalHooksEnabled: config.enableEvalHooks,
  circuitBreakers: circuitBreaker.allSnapshots(),
  queue: db.getQueueStats(),
}));

app.get('/metrics', async (_, reply) => {
  const cacheTotal = metrics.cacheHitsTotal + metrics.cacheMissesTotal;
  const hitRate = cacheTotal > 0 ? metrics.cacheHitsTotal / cacheTotal : 0;
  const lines = [
    '# HELP tomato_requests_total Total chat completion requests',
    '# TYPE tomato_requests_total counter',
    `tomato_requests_total ${metrics.requestsTotal}`,
    '# HELP tomato_errors_total Total failed requests',
    '# TYPE tomato_errors_total counter',
    `tomato_errors_total ${metrics.errorsTotal}`,
    '# HELP tomato_cache_hit_rate Semantic cache hit ratio',
    '# TYPE tomato_cache_hit_rate gauge',
    `tomato_cache_hit_rate ${hitRate.toFixed(4)}`,
    '# HELP tomato_fallbacks_total Total requests that used provider fallback',
    '# TYPE tomato_fallbacks_total counter',
    `tomato_fallbacks_total ${metrics.fallbacksTotal}`,
    '# HELP tomato_pii_redactions_total Total PII entities redacted',
    '# TYPE tomato_pii_redactions_total counter',
    `tomato_pii_redactions_total ${metrics.piiRedactionsTotal}`,
    '# HELP tomato_schema_repairs_total Total JSON schema auto-repair retries',
    '# TYPE tomato_schema_repairs_total counter',
    `tomato_schema_repairs_total ${metrics.schemaRepairsTotal}`,
    '# HELP tomato_circuit_breaker_state 0=CLOSED, 1=HALF_OPEN, 2=OPEN',
    '# TYPE tomato_circuit_breaker_state gauge',
    ...circuitBreaker.allSnapshots().map((s) => {
      const val = s.state === 'OPEN' ? 2 : s.state === 'HALF_OPEN' ? 1 : 0;
      return `tomato_circuit_breaker_state{provider="${s.provider}"} ${val}`;
    }),
  ];
  reply.header('Content-Type', 'text/plain; version=0.0.4').send(lines.join('\n') + '\n');
});

// ---- OpenAI-compatible GET /v1/models ----
app.get('/v1/models', async () => {
  const availableProviders = new Set(providers.keys());
  const models = MODEL_CATALOG.filter((m) => availableProviders.has(m.provider)).map((m) => ({
    id: m.model,
    object: 'model',
    created: 1700000000,
    owned_by: m.provider,
  }));
  models.unshift({ id: 'auto', object: 'model', created: 1700000000, owned_by: 'tomato-router' });
  return { object: 'list', data: models };
});

// ---- Required Automated Eval Test Hooks (env-flagged via ENABLE_EVAL_HOOKS) ----
if (config.enableEvalHooks) {
  app.get('/api/eval/providers', async () => ({
    providers: Array.from(providers.keys()),
  }));

  app.post('/api/eval/team', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as {
      name?: string;
      rpm?: number;
      budget_inr?: number;
      budget_tokens?: number;
      blocked_topics?: string[];
      routing_strategy?: RoutingStrategy;
      cache_enabled?: boolean;
    };
    const team = db.createTeam({
      name: body.name ?? `Eval Team ${Date.now().toString(36)}`,
      rpmLimit: body.rpm ?? 120,
      budgetInr: body.budget_inr ?? 500,
      budgetTokens: body.budget_tokens ?? 1_000_000,
      blockedTopics: body.blocked_topics ?? [],
      routingStrategy: body.routing_strategy ?? 'cheapest',
      cacheEnabled: body.cache_enabled ?? true,
    });
    const { rawKey, keyPrefix, keyHash } = generateApiKey(team.slug);
    const key = db.createApiKey({
      teamId: team.id,
      name: 'eval-default-key',
      keyPrefix,
      keyHash,
      rpmLimit: body.rpm ?? null,
    });
    return reply.code(201).send({
      api_key: rawKey,
      team_id: team.id,
      team_slug: team.slug,
      key_id: key.id,
      rpm: team.rpmLimit,
      budget_inr: team.budgetInr,
      blocked_topics: team.blockedTopics,
    });
  });

  // Helper endpoint for cache invalidation / breaker reset during tests
  app.post('/api/eval/reset-breakers', async () => {
    for (const p of providers.keys()) circuitBreaker.reset(p);
    return { ok: true, circuitBreakers: circuitBreaker.allSnapshots() };
  });
}

// ---- Primary Data Plane Endpoint: POST /v1/chat/completions ----
app.post('/v1/chat/completions', async (req: FastifyRequest, reply: FastifyReply) => {
  const reqStart = performance.now();
  const requestId = (req.headers['x-request-id'] as string | undefined) ?? generateId('req');
  const traceId = generateId('trc');
  metrics.requestsTotal++;

  // 1. Authenticate API key
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
    metrics.errorsTotal++;
    return openAiError(reply, 401, 'Missing Authorization: Bearer <api_key> header', 'authentication_error', 'missing_api_key');
  }
  const rawKey = authHeader.slice(7).trim();
  const auth = lookupAuth(rawKey);
  if (!auth || !auth.key.isActive || !auth.team.isActive) {
    metrics.errorsTotal++;
    return openAiError(reply, 401, 'Invalid or revoked API key', 'authentication_error', 'invalid_api_key');
  }
  const { key: apiKey } = auth;
  // Always grab fresh team record for instant budget & policy enforcement
  const team = db.getTeamById(auth.team.id) ?? auth.team;
  if (!team.isActive) {
    invalidateAuthCacheForTeam(team.id);
    metrics.errorsTotal++;
    return openAiError(reply, 401, 'Team is deactivated', 'authentication_error', 'team_inactive');
  }

  // 2. Parse request body
  const body = (req.body ?? {}) as ChatCompletionRequest;
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    metrics.errorsTotal++;
    return openAiError(reply, 400, '`messages` must be a non-empty array', 'invalid_request_error', 'invalid_messages');
  }

  // 3. Per-key RPM rate limit check
  const effectiveRpm = apiKey.rpmLimit ?? team.rpmLimit;
  const rl = rateLimiter.check(apiKey.id, effectiveRpm);
  reply.header('X-RateLimit-Limit-Requests', String(rl.limit));
  reply.header('X-RateLimit-Remaining-Requests', String(rl.remaining));
  if (!rl.allowed) {
    metrics.errorsTotal++;
    reply.header('Retry-After', String(rl.resetSeconds));
    sendTrace({
      id: traceId,
      requestId,
      teamId: team.id,
      teamName: team.name,
      apiKeyId: apiKey.id,
      route: '/v1/chat/completions',
      routingStrategy: team.routingStrategy,
      requestedModel: body.model ?? 'auto',
      provider: 'gateway',
      model: body.model ?? 'auto',
      promptSlug: null,
      promptVersion: null,
      abVariant: null,
      isStream: Boolean(body.stream),
      hasTools: Boolean(body.tools && body.tools.length > 0),
      statusCode: 429,
      errorType: 'rate_limit_error',
      errorMessage: `Rate limit exceeded (${effectiveRpm} RPM)`,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costInr: 0,
      totalLatencyMs: Number((performance.now() - reqStart).toFixed(2)),
      providerLatencyMs: 0,
      gatewayOverheadMs: Number((performance.now() - reqStart).toFixed(2)),
      ttftMs: null,
      cacheHit: false,
      cacheSimilarity: null,
      fallbackUsed: false,
      fallbackChain: [],
      retryCount: 0,
      chaosTriggered: false,
      chaosTarget: null,
      piiRedactedCount: 0,
      piiTypes: [],
      blockedTopic: null,
      schemaValidated: false,
      schemaRepaired: false,
      redactedPromptPreview: getLastUserText(body.messages),
      redactedResponsePreview: '',
      metadata: body.metadata ?? {},
      createdAt: new Date().toISOString(),
    });
    return openAiError(
      reply,
      429,
      `Rate limit exceeded for API key (${effectiveRpm} requests per minute). Retry after ${rl.resetSeconds}s.`,
      'rate_limit_error',
      'rate_limit_exceeded'
    );
  }

  // 4. Per-team ₹ INR and token budget enforcement
  if (team.spentInr >= team.budgetInr || team.spentTokens >= team.budgetTokens) {
    metrics.errorsTotal++;
    const reason =
      team.spentInr >= team.budgetInr
        ? `Team INR budget exceeded (₹${team.spentInr.toFixed(4)} / ₹${team.budgetInr.toFixed(2)})`
        : `Team token budget exceeded (${team.spentTokens} / ${team.budgetTokens} tokens)`;
    sendTrace({
      id: traceId,
      requestId,
      teamId: team.id,
      teamName: team.name,
      apiKeyId: apiKey.id,
      route: '/v1/chat/completions',
      routingStrategy: team.routingStrategy,
      requestedModel: body.model ?? 'auto',
      provider: 'gateway',
      model: body.model ?? 'auto',
      promptSlug: null,
      promptVersion: null,
      abVariant: null,
      isStream: Boolean(body.stream),
      hasTools: Boolean(body.tools && body.tools.length > 0),
      statusCode: 429,
      errorType: 'budget_exceeded_error',
      errorMessage: reason,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costInr: 0,
      totalLatencyMs: Number((performance.now() - reqStart).toFixed(2)),
      providerLatencyMs: 0,
      gatewayOverheadMs: Number((performance.now() - reqStart).toFixed(2)),
      ttftMs: null,
      cacheHit: false,
      cacheSimilarity: null,
      fallbackUsed: false,
      fallbackChain: [],
      retryCount: 0,
      chaosTriggered: false,
      chaosTarget: null,
      piiRedactedCount: 0,
      piiTypes: [],
      blockedTopic: null,
      schemaValidated: false,
      schemaRepaired: false,
      redactedPromptPreview: getLastUserText(body.messages),
      redactedResponsePreview: '',
      metadata: body.metadata ?? {},
      createdAt: new Date().toISOString(),
    });
    return openAiError(reply, 429, reason, 'budget_exceeded_error', 'budget_exceeded');
  }

  // 5. Optional Prompt Registry resolution (X-Tomato-Prompt: slug@version|active)
  let workingMessages: ChatMessage[] = body.messages;
  let promptSlug: string | null = null;
  let promptVersionNum: number | null = null;
  const promptHeader = req.headers['x-tomato-prompt'] as string | undefined;
  if (promptHeader) {
    const [slugPart, versionPart] = promptHeader.split('@');
    const resolved = db.resolvePrompt(slugPart.trim(), versionPart?.trim());
    if (resolved) {
      promptSlug = resolved.prompt.slug;
      promptVersionNum = resolved.version.version;
      let vars: Record<string, string> = {};
      const varsHeader = req.headers['x-tomato-prompt-vars'] as string | undefined;
      if (varsHeader) {
        try {
          vars = JSON.parse(varsHeader) as Record<string, string>;
        } catch {
          vars = {};
        }
      }
      const renderedSystem = renderTemplate(resolved.version.systemTemplate, vars);
      const renderedUser = renderTemplate(resolved.version.userTemplate, vars);
      workingMessages = [
        { role: 'system', content: renderedSystem },
        ...(renderedUser && vars && Object.keys(vars).length > 0 ? [{ role: 'user' as const, content: renderedUser }] : []),
        ...body.messages,
      ];
    }
  }

  // 6. Guardrails: Blocked Topics check
  const topicCheck = checkBlockedTopics(workingMessages, team.blockedTopics);
  if (topicCheck.blocked) {
    metrics.errorsTotal++;
    metrics.blockedTopicsTotal++;
    sendTrace({
      id: traceId,
      requestId,
      teamId: team.id,
      teamName: team.name,
      apiKeyId: apiKey.id,
      route: '/v1/chat/completions',
      routingStrategy: team.routingStrategy,
      requestedModel: body.model ?? 'auto',
      provider: 'gateway',
      model: body.model ?? 'auto',
      promptSlug,
      promptVersion: promptVersionNum,
      abVariant: null,
      isStream: Boolean(body.stream),
      hasTools: Boolean(body.tools && body.tools.length > 0),
      statusCode: 400,
      errorType: 'policy_violation',
      errorMessage: topicCheck.reason,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costInr: 0,
      totalLatencyMs: Number((performance.now() - reqStart).toFixed(2)),
      providerLatencyMs: 0,
      gatewayOverheadMs: Number((performance.now() - reqStart).toFixed(2)),
      ttftMs: null,
      cacheHit: false,
      cacheSimilarity: null,
      fallbackUsed: false,
      fallbackChain: [],
      retryCount: 0,
      chaosTriggered: false,
      chaosTarget: null,
      piiRedactedCount: 0,
      piiTypes: [],
      blockedTopic: topicCheck.topic,
      schemaValidated: false,
      schemaRepaired: false,
      redactedPromptPreview: getLastUserText(workingMessages),
      redactedResponsePreview: '',
      metadata: body.metadata ?? {},
      createdAt: new Date().toISOString(),
    });
    return openAiError(reply, 400, topicCheck.reason ?? 'Blocked topic detected', 'policy_violation', 'blocked_topic');
  }

  // 7. Guardrails: PII Redaction BEFORE provider & logs (EN + Hindi/Devanagari)
  const piiResult = redactMessages(workingMessages);
  if (piiResult.count > 0) metrics.piiRedactionsTotal += piiResult.count;
  const sanitizedMessages = piiResult.messages;
  const sanitizedRequest: ChatCompletionRequest = {
    ...body,
    messages: sanitizedMessages,
  };

  // Parse chaos header (e.g. X-Tomato-Chaos: fail-provider=openai)
  const { failProvider: chaosTarget } = parseChaosHeader(req.headers['x-tomato-chaos']);
  const chaosTriggered = Boolean(chaosTarget);

  // Build route plan (handles unknown models / "auto", team strategy, A/B split)
  const policy = db.getRoutingPolicyById(team.routingPolicyId) ?? db.getRoutingPolicyByStrategy(team.routingStrategy);
  const plan = buildRoutePlan({
    requestedModel: body.model,
    team,
    policy,
    providers,
  });

  const hasTools = Boolean(body.tools && body.tools.length > 0);
  const bypassCache = req.headers['x-tomato-cache'] === 'bypass' || chaosTriggered;
  const cacheEligible =
    config.semanticCacheEnabled &&
    team.cacheEnabled &&
    !body.stream &&
    !hasTools &&
    !bypassCache &&
    (body.temperature ?? 0) <= 0.7 &&
    body.response_format?.type !== 'json_schema';

  // 8. Semantic Cache Lookup (strictly isolated per team_id + entity conflict guard)
  const promptTextForCache = extractMessagesText(sanitizedMessages);
  const lastUserForCache = getLastUserText(sanitizedMessages);
  const modelScope = body.model && body.model !== 'auto' ? body.model : `auto:${plan.strategy}`;
  const exactHash = crypto.createHash('sha256').update(`${modelScope}\n${promptTextForCache}`).digest('hex');
  let queryEmbedding: number[] | null = null;
  let entitySignature: string[] = [];

  if (cacheEligible) {
    entitySignature = extractEntitySignature(lastUserForCache || promptTextForCache);
    queryEmbedding = await computeEmbedding(lastUserForCache || promptTextForCache, {
      openaiApiKey: config.openaiApiKey || undefined,
      openaiBaseUrl: config.openaiBaseUrl,
    });
    const cacheHit = db.lookupSemanticCache({
      teamId: team.id,
      modelScope,
      exactHash,
      embedding: queryEmbedding,
      entitySignature,
      threshold: team.cacheThreshold,
    });
    if (cacheHit.hit && cacheHit.responseJson) {
      metrics.cacheHitsTotal++;
      const parsedResp = JSON.parse(cacheHit.responseJson) as ChatCompletionResponse;
      const totalLatencyMs = Number((performance.now() - reqStart).toFixed(2));
      reply.header('X-Tomato-Trace-Id', traceId);
      reply.header('X-Tomato-Cache', 'HIT');
      reply.header('X-Tomato-Provider', cacheHit.provider ?? 'cache');
      reply.header('X-Tomato-Model', cacheHit.model ?? parsedResp.model);
      reply.header('X-Tomato-Gateway-Overhead-Ms', String(totalLatencyMs));

      const enriched: ChatCompletionResponse = {
        ...parsedResp,
        tomato: {
          trace_id: traceId,
          provider: cacheHit.provider ?? 'cache',
          requested_model: plan.requestedModel,
          routing_strategy: plan.strategy,
          cache_hit: true,
          cache_similarity: cacheHit.similarity,
          fallback_used: false,
          fallback_chain: [],
          pii_redacted_count: piiResult.count,
          schema_repaired: false,
          cost_inr: 0,
          latency_ms: totalLatencyMs,
          provider_latency_ms: 0,
          gateway_overhead_ms: totalLatencyMs,
          ...(promptSlug ? { prompt_slug: promptSlug, prompt_version: promptVersionNum ?? undefined } : {}),
          ...(plan.abVariant ? { ab_variant: plan.abVariant } : {}),
        },
      };

      reply.code(200).send(enriched);
      sendTrace({
        id: traceId,
        requestId,
        teamId: team.id,
        teamName: team.name,
        apiKeyId: apiKey.id,
        route: '/v1/chat/completions',
        routingStrategy: plan.strategy,
        requestedModel: plan.requestedModel,
        provider: cacheHit.provider ?? 'cache',
        model: cacheHit.model ?? parsedResp.model,
        promptSlug,
        promptVersion: promptVersionNum,
        abVariant: plan.abVariant,
        isStream: false,
        hasTools: false,
        statusCode: 200,
        errorType: null,
        errorMessage: null,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costInr: 0,
        totalLatencyMs,
        providerLatencyMs: 0,
        gatewayOverheadMs: totalLatencyMs,
        ttftMs: null,
        cacheHit: true,
        cacheSimilarity: cacheHit.similarity ?? 1,
        fallbackUsed: false,
        fallbackChain: [],
        retryCount: 0,
        chaosTriggered: false,
        chaosTarget: null,
        piiRedactedCount: piiResult.count,
        piiTypes: piiResult.types,
        blockedTopic: null,
        schemaValidated: false,
        schemaRepaired: false,
        redactedPromptPreview: lastUserForCache,
        redactedResponsePreview: parsedResp.choices?.[0]?.message?.content ?? '',
        metadata: body.metadata ?? {},
        createdAt: new Date().toISOString(),
      });
      return;
    }
    metrics.cacheMissesTotal++;
  }

  // 9. Execute with Retries, Backoff, Circuit Breaker & Automatic Fallback
  const fallbackChain: string[] = [];
  let retryCount = 0;
  let lastError: Error | null = null;
  const maxRetries = Math.min(policy?.maxRetries ?? config.providerMaxRetries, 3);
  const timeoutMs = policy?.timeoutMs ?? config.providerTimeoutMs;

  if (body.stream) {
    // ---- STREAMING SSE PATH ----
    let succeeded = false;
    for (const target of plan.targets) {
      const adapter = providers.get(target.provider);
      if (!adapter) continue;

      if (chaosTarget && target.provider.toLowerCase() === chaosTarget) {
        fallbackChain.push(`${target.provider}:${target.model}:chaos_failed`);
        lastError = new ProviderError({
          provider: target.provider,
          statusCode: 503,
          retryable: true,
          message: `Chaos fault injected for provider "${target.provider}"`,
        });
        continue;
      }

      if (!circuitBreaker.canRequest(target.provider)) {
        fallbackChain.push(`${target.provider}:${target.model}:circuit_open`);
        continue;
      }

      let sseStarted = false;
      const attemptStart = performance.now();
      let ttftMs: number | null = null;
      try {
        const result = await adapter.chatStream(sanitizedRequest, target.model, timeoutMs, (chunk) => {
          if (!sseStarted) {
            sseStarted = true;
            ttftMs = Number((performance.now() - attemptStart).toFixed(2));
            const preOverhead = Number((attemptStart - reqStart).toFixed(2));
            reply.raw.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Tomato-Trace-Id': traceId,
              'X-Tomato-Provider': target.provider,
              'X-Tomato-Model': target.model,
              'X-Tomato-Cache': 'MISS',
              'X-Tomato-Fallback': fallbackChain.length > 0 ? 'true' : 'false',
              'X-Tomato-Gateway-Overhead-Ms': String(preOverhead),
            });
          }
          reply.raw.write(`data: ${chunk.sseData}\n\n`);
        });

        // If stream returned 0 chunks cleanly, still close headers
        if (!sseStarted) {
          reply.raw.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Tomato-Trace-Id': traceId,
            'X-Tomato-Provider': target.provider,
            'X-Tomato-Model': target.model,
          });
        }
        reply.raw.write('data: [DONE]\n\n');
        reply.raw.end();

        const providerLatencyMs = Number((performance.now() - attemptStart).toFixed(2));
        const totalLatencyMs = Number((performance.now() - reqStart).toFixed(2));
        const gatewayOverheadMs = Number(Math.max(0.1, totalLatencyMs - providerLatencyMs).toFixed(2));
        const fallbackUsed = fallbackChain.length > 0;
        if (fallbackUsed) metrics.fallbacksTotal++;
        circuitBreaker.recordSuccess(target.provider);
        succeeded = true;

        const costInr = calculateCostInr(
          target.provider,
          target.model,
          result.usage.prompt_tokens,
          result.usage.completion_tokens,
          config.usdToInr
        );

        // Off-hot-path accounting & trace enqueue
        setImmediate(() => {
          try {
            db.addTeamSpend(team.id, costInr, result.usage.total_tokens);
            db.touchApiKey(apiKey.id);
          } catch {
            // Non-blocking
          }
        });

        sendTrace({
          id: traceId,
          requestId,
          teamId: team.id,
          teamName: team.name,
          apiKeyId: apiKey.id,
          route: '/v1/chat/completions',
          routingStrategy: plan.strategy,
          requestedModel: plan.requestedModel,
          provider: target.provider,
          model: target.model,
          promptSlug,
          promptVersion: promptVersionNum,
          abVariant: plan.abVariant,
          isStream: true,
          hasTools: hasTools || result.hasToolCalls,
          statusCode: 200,
          errorType: null,
          errorMessage: null,
          promptTokens: result.usage.prompt_tokens,
          completionTokens: result.usage.completion_tokens,
          totalTokens: result.usage.total_tokens,
          costInr,
          totalLatencyMs,
          providerLatencyMs,
          gatewayOverheadMs,
          ttftMs,
          cacheHit: false,
          cacheSimilarity: null,
          fallbackUsed,
          fallbackChain,
          retryCount,
          chaosTriggered,
          chaosTarget,
          piiRedactedCount: piiResult.count,
          piiTypes: piiResult.types,
          blockedTopic: null,
          schemaValidated: false,
          schemaRepaired: false,
          redactedPromptPreview: lastUserForCache,
          redactedResponsePreview: result.text,
          metadata: body.metadata ?? {},
          createdAt: new Date().toISOString(),
        });
        return;
      } catch (err) {
        if (sseStarted) {
          // Cannot fail over mid-stream cleanly
          reply.raw.write(`data: ${JSON.stringify({ error: { message: (err as Error).message } })}\n\n`);
          reply.raw.write('data: [DONE]\n\n');
          reply.raw.end();
          circuitBreaker.recordFailure(target.provider);
          metrics.errorsTotal++;
          return;
        }
        lastError = err as Error;
        circuitBreaker.recordFailure(target.provider);
        fallbackChain.push(`${target.provider}:${target.model}:${err instanceof ProviderError ? err.statusCode : 'err'}`);
      }
    }

    if (!succeeded) {
      metrics.errorsTotal++;
      return openAiError(
        reply,
        502,
        `All providers failed for streaming request: ${lastError?.message ?? 'No healthy providers available'}`,
        'provider_error',
        'all_providers_failed'
      );
    }
    return;
  }

  // ---- NON-STREAMING PATH ----
  let winner: {
    provider: string;
    model: string;
    response: ChatCompletionResponse;
    providerLatencyMs: number;
  } | null = null;

  for (const target of plan.targets) {
    const adapter = providers.get(target.provider);
    if (!adapter) continue;

    // Chaos header simulation (per-request only, does not mutate global breaker)
    if (chaosTarget && target.provider.toLowerCase() === chaosTarget) {
      fallbackChain.push(`${target.provider}:${target.model}:chaos_failed`);
      lastError = new ProviderError({
        provider: target.provider,
        statusCode: 503,
        retryable: true,
        message: `Chaos fault injected for provider "${target.provider}"`,
      });
      continue;
    }

    if (!circuitBreaker.canRequest(target.provider)) {
      fallbackChain.push(`${target.provider}:${target.model}:circuit_open`);
      continue;
    }

    let attempt = 0;
    while (attempt <= maxRetries) {
      const attemptStart = performance.now();
      try {
        const resp = await adapter.chat(sanitizedRequest, target.model, timeoutMs);
        const providerLatencyMs = Number((performance.now() - attemptStart).toFixed(2));
        circuitBreaker.recordSuccess(target.provider);
        winner = { provider: target.provider, model: target.model, response: resp, providerLatencyMs };
        break;
      } catch (err) {
        const e = err as Error;
        lastError = e;
        const pErr = err instanceof ProviderError ? err : null;
        if (pErr && !pErr.retryable) {
          // 4xx client errors don't trip breaker or retry
          metrics.errorsTotal++;
          return openAiError(reply, pErr.statusCode, pErr.message, pErr.errorType, 'provider_rejected');
        }
        attempt++;
        if (attempt <= maxRetries) {
          retryCount++;
          // Exponential backoff with jitter (capped low for responsiveness)
          const delayMs = Math.min(800, 80 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 40);
          await sleep(delayMs);
        } else {
          circuitBreaker.recordFailure(target.provider);
          fallbackChain.push(`${target.provider}:${target.model}:${pErr ? pErr.statusCode : 'err'}`);
        }
      }
    }

    if (winner) break;
  }

  if (!winner) {
    metrics.errorsTotal++;
    const totalLatencyMs = Number((performance.now() - reqStart).toFixed(2));
    sendTrace({
      id: traceId,
      requestId,
      teamId: team.id,
      teamName: team.name,
      apiKeyId: apiKey.id,
      route: '/v1/chat/completions',
      routingStrategy: plan.strategy,
      requestedModel: plan.requestedModel,
      provider: 'none',
      model: plan.requestedModel,
      promptSlug,
      promptVersion: promptVersionNum,
      abVariant: plan.abVariant,
      isStream: false,
      hasTools,
      statusCode: 502,
      errorType: 'all_providers_failed',
      errorMessage: lastError?.message ?? 'No healthy providers available',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costInr: 0,
      totalLatencyMs,
      providerLatencyMs: 0,
      gatewayOverheadMs: totalLatencyMs,
      ttftMs: null,
      cacheHit: false,
      cacheSimilarity: null,
      fallbackUsed: fallbackChain.length > 0,
      fallbackChain,
      retryCount,
      chaosTriggered,
      chaosTarget,
      piiRedactedCount: piiResult.count,
      piiTypes: piiResult.types,
      blockedTopic: null,
      schemaValidated: false,
      schemaRepaired: false,
      redactedPromptPreview: lastUserForCache,
      redactedResponsePreview: '',
      metadata: body.metadata ?? {},
      createdAt: new Date().toISOString(),
    });
    return openAiError(
      reply,
      502,
      `All providers failed: ${lastError?.message ?? 'No healthy providers available'}`,
      'provider_error',
      'all_providers_failed'
    );
  }

  // 10. Guardrails: JSON Schema Output Validation + 1 Automatic Repair Retry
  let finalResponse = winner.response;
  let totalProviderLatencyMs = winner.providerLatencyMs;
  let totalPromptTokens = finalResponse.usage?.prompt_tokens ?? 0;
  let totalCompletionTokens = finalResponse.usage?.completion_tokens ?? 0;
  let schemaValidated = false;
  let schemaRepaired = false;

  if (body.response_format?.type === 'json_schema' && body.response_format.json_schema?.schema) {
    schemaValidated = true;
    const schema = body.response_format.json_schema.schema;
    const rawOut = finalResponse.choices?.[0]?.message?.content ?? '';
    const check = validateJsonAgainstSchema(rawOut, schema);
    if (!check.valid) {
      const adapter = providers.get(winner.provider);
      if (adapter) {
        const repairMessages = buildSchemaRepairMessages(sanitizedMessages, rawOut, schema, check.errors);
        const repairStart = performance.now();
        try {
          const repairedResp = await adapter.chat(
            { ...sanitizedRequest, messages: repairMessages, stream: false },
            winner.model,
            timeoutMs
          );
          totalProviderLatencyMs += Number((performance.now() - repairStart).toFixed(2));
          totalPromptTokens += repairedResp.usage?.prompt_tokens ?? 0;
          totalCompletionTokens += repairedResp.usage?.completion_tokens ?? 0;
          const recheck = validateJsonAgainstSchema(repairedResp.choices?.[0]?.message?.content ?? '', schema);
          finalResponse = repairedResp;
          if (recheck.valid) {
            schemaRepaired = true;
            metrics.schemaRepairsTotal++;
          }
        } catch {
          // Keep original output if repair call itself failed
        }
      }
    }
  }

  const totalTokens = totalPromptTokens + totalCompletionTokens;
  const costInr = calculateCostInr(winner.provider, winner.model, totalPromptTokens, totalCompletionTokens, config.usdToInr);
  const fallbackUsed = fallbackChain.length > 0;
  if (fallbackUsed) metrics.fallbacksTotal++;

  const totalLatencyMs = Number((performance.now() - reqStart).toFixed(2));
  const gatewayOverheadMs = Number(Math.max(0.1, totalLatencyMs - totalProviderLatencyMs).toFixed(2));

  finalResponse.usage = {
    prompt_tokens: totalPromptTokens,
    completion_tokens: totalCompletionTokens,
    total_tokens: totalTokens,
  };

  const enriched: ChatCompletionResponse = {
    ...finalResponse,
    tomato: {
      trace_id: traceId,
      provider: winner.provider,
      requested_model: plan.requestedModel,
      routing_strategy: plan.strategy,
      cache_hit: false,
      fallback_used: fallbackUsed,
      fallback_chain: fallbackChain,
      pii_redacted_count: piiResult.count,
      schema_repaired: schemaRepaired,
      cost_inr: costInr,
      latency_ms: totalLatencyMs,
      provider_latency_ms: Number(totalProviderLatencyMs.toFixed(2)),
      gateway_overhead_ms: gatewayOverheadMs,
      ...(promptSlug ? { prompt_slug: promptSlug, prompt_version: promptVersionNum ?? undefined } : {}),
      ...(plan.abVariant ? { ab_variant: plan.abVariant } : {}),
    },
  };

  reply.header('X-Tomato-Trace-Id', traceId);
  reply.header('X-Tomato-Cache', 'MISS');
  reply.header('X-Tomato-Provider', winner.provider);
  reply.header('X-Tomato-Model', winner.model);
  reply.header('X-Tomato-Fallback', fallbackUsed ? 'true' : 'false');
  reply.header('X-Tomato-Gateway-Overhead-Ms', String(gatewayOverheadMs));

  // Send HTTP response immediately (hot path ENDS here!)
  reply.code(200).send(enriched);

  // ---- ASYNC OFF-HOT-PATH WORK ----
  const assistantText = finalResponse.choices?.[0]?.message?.content ?? '';

  // A. Update team spend & API key last-used timestamp
  setImmediate(() => {
    try {
      db.addTeamSpend(team.id, costInr, totalTokens);
      db.touchApiKey(apiKey.id);
    } catch {
      // Non-blocking
    }
  });

  // B. Store in semantic cache if eligible & no tool_calls in output
  if (cacheEligible && assistantText && !finalResponse.choices?.[0]?.message?.tool_calls?.length) {
    const emb = queryEmbedding;
    const responseToCache = JSON.stringify({
      id: finalResponse.id,
      object: finalResponse.object,
      created: finalResponse.created,
      model: finalResponse.model,
      choices: finalResponse.choices,
      usage: finalResponse.usage,
    });
    setImmediate(() => {
      try {
        if (emb) {
          db.storeSemanticCache({
            teamId: team.id,
            modelScope,
            exactHash,
            entitySignature,
            normalizedPrompt: lastUserForCache || promptTextForCache,
            embedding: emb,
            responseJson: responseToCache,
            provider: winner.provider,
            model: winner.model,
            ttlSeconds: team.cacheTtlSeconds,
          });
        }
      } catch {
        // Non-blocking
      }
    });
  }

  // C. Shadow traffic fan-out (G3)
  if (
    team.shadowEnabled &&
    team.shadowProvider &&
    team.shadowModel &&
    !hasTools &&
    Math.random() <= team.shadowSampleRate &&
    !(team.shadowProvider === winner.provider && team.shadowModel === winner.model)
  ) {
    dispatchShadowRequest({
      db,
      providers,
      traceId,
      teamId: team.id,
      shadowProvider: team.shadowProvider,
      shadowModel: team.shadowModel,
      request: sanitizedRequest,
      primaryProvider: winner.provider,
      primaryModel: winner.model,
      primaryLatencyMs: Number(totalProviderLatencyMs.toFixed(2)),
      primaryCostInr: costInr,
      primaryOutput: assistantText,
      timeoutMs,
      usdToInr: config.usdToInr,
    });
  }

  // D. Enqueue trace event to async trace pipeline
  sendTrace({
    id: traceId,
    requestId,
    teamId: team.id,
    teamName: team.name,
    apiKeyId: apiKey.id,
    route: '/v1/chat/completions',
    routingStrategy: plan.strategy,
    requestedModel: plan.requestedModel,
    provider: winner.provider,
    model: winner.model,
    promptSlug,
    promptVersion: promptVersionNum,
    abVariant: plan.abVariant,
    isStream: false,
    hasTools,
    statusCode: 200,
    errorType: null,
    errorMessage: null,
    promptTokens: totalPromptTokens,
    completionTokens: totalCompletionTokens,
    totalTokens,
    costInr,
    totalLatencyMs,
    providerLatencyMs: Number(totalProviderLatencyMs.toFixed(2)),
    gatewayOverheadMs,
    ttftMs: null,
    cacheHit: false,
    cacheSimilarity: null,
    fallbackUsed,
    fallbackChain,
    retryCount,
    chaosTriggered,
    chaosTarget,
    piiRedactedCount: piiResult.count,
    piiTypes: piiResult.types,
    blockedTopic: null,
    schemaValidated,
    schemaRepaired,
    redactedPromptPreview: lastUserForCache,
    redactedResponsePreview: assistantText,
    metadata: body.metadata ?? {},
    createdAt: new Date().toISOString(),
  });
});

const start = async () => {
  await app.listen({ port: config.gatewayPort, host: '0.0.0.0' });
  console.log(`[gateway] Listening on http://localhost:${config.gatewayPort}`);
  console.log(`[gateway] Active providers: ${Array.from(providers.keys()).join(', ')}`);
  console.log(`[gateway] Eval hooks: ${config.enableEvalHooks ? 'ENABLED' : 'DISABLED'}`);
};

start().catch((err) => {
  console.error('[gateway] Failed to start:', err);
  process.exit(1);
});

process.on('SIGINT', async () => {
  await traceQueue.close();
  db.close();
  process.exit(0);
});
