import Fastify from 'fastify';
import cors from '@fastify/cors';
import {
  MODEL_CATALOG,
  TomatoDatabase,
  generateApiKey,
  loadConfig,
  type EvalRunVariant,
  type RoutingPolicy,
  type RoutingStrategy,
  type Team,
} from '@tomato/shared';
import { createMockOrdersDb, runRefundAgent } from '@tomato/refund-agent';

const config = loadConfig();
const db = new TomatoDatabase(config.sqlitePath);
db.ensureDefaultPolicies();

const app = Fastify({ logger: false });
await app.register(cors, { origin: true });

app.get('/health', async () => ({
  status: 'ok',
  service: 'control-plane',
  queue: db.getQueueStats(),
}));

// ---- Analytics & Overview ----
app.get('/api/overview', async (req) => {
  const query = req.query as { hours?: string };
  const hours = Math.max(1, Math.min(720, Number(query.hours ?? 24)));
  const analytics = db.getAnalytics(hours);
  const providerHealth = db.listProviderHealth();
  const cacheStats = db.getSemanticCacheStats();
  const queueStats = db.getQueueStats();
  const teams = db.listTeams();
  const shadow = db.listShadowComparisons(20);

  return {
    analytics,
    providerHealth,
    cacheStats,
    queueStats,
    teamCount: teams.length,
    shadowCount: shadow.length,
    modelCatalog: MODEL_CATALOG,
  };
});

// ---- Teams & API Keys ----
app.get('/api/teams', async () => {
  const teams = db.listTeams();
  const keys = db.listApiKeys();
  const keysByTeam = new Map<string, typeof keys>();
  for (const k of keys) {
    const arr = keysByTeam.get(k.teamId) ?? [];
    arr.push(k);
    keysByTeam.set(k.teamId, arr);
  }
  return {
    teams: teams.map((t) => ({
      ...t,
      keys: (keysByTeam.get(t.id) ?? []).map(({ keyHash: _omit, ...rest }) => rest),
    })),
  };
});

app.post('/api/teams', async (req, reply) => {
  const body = (req.body ?? {}) as Partial<Team> & { name: string };
  if (!body.name?.trim()) {
    return reply.code(400).send({ error: 'Team name is required' });
  }
  const team = db.createTeam(body);
  const { rawKey, keyPrefix, keyHash } = generateApiKey(team.slug);
  const key = db.createApiKey({
    teamId: team.id,
    name: 'default',
    keyPrefix,
    keyHash,
  });
  return reply.code(201).send({
    team,
    apiKey: { id: key.id, name: key.name, keyPrefix: key.keyPrefix, rawKey },
  });
});

app.patch('/api/teams/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  const patch = (req.body ?? {}) as Partial<Team>;
  const updated = db.updateTeam(id, patch);
  if (!updated) return reply.code(404).send({ error: 'Team not found' });
  return { team: updated };
});

app.post('/api/teams/:id/reset-spend', async (req, reply) => {
  const { id } = req.params as { id: string };
  const team = db.getTeamById(id);
  if (!team) return reply.code(404).send({ error: 'Team not found' });
  db.resetTeamSpend(id);
  return { team: db.getTeamById(id) };
});

app.post('/api/teams/:id/keys', async (req, reply) => {
  const { id } = req.params as { id: string };
  const team = db.getTeamById(id);
  if (!team) return reply.code(404).send({ error: 'Team not found' });
  const body = (req.body ?? {}) as { name?: string; rpmLimit?: number | null };
  const { rawKey, keyPrefix, keyHash } = generateApiKey(team.slug);
  const key = db.createApiKey({
    teamId: team.id,
    name: body.name ?? `key-${Date.now().toString(36)}`,
    keyPrefix,
    keyHash,
    rpmLimit: body.rpmLimit ?? null,
  });
  return reply.code(201).send({
    key: { id: key.id, teamId: key.teamId, name: key.name, keyPrefix: key.keyPrefix, rpmLimit: key.rpmLimit, createdAt: key.createdAt },
    rawKey,
  });
});

app.delete('/api/keys/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  const ok = db.revokeApiKey(id);
  if (!ok) return reply.code(404).send({ error: 'API key not found' });
  return { ok: true };
});

// ---- Routing Policies ----
app.get('/api/policies', async () => ({
  policies: db.listRoutingPolicies(),
  modelCatalog: MODEL_CATALOG,
}));

app.post('/api/policies', async (req, reply) => {
  const body = req.body as Omit<RoutingPolicy, 'createdAt' | 'updatedAt'>;
  if (!body?.id || !body?.name || !body?.strategy) {
    return reply.code(400).send({ error: 'id, name, and strategy are required' });
  }
  const saved = db.upsertRoutingPolicy(body);
  return reply.code(200).send({ policy: saved });
});

// ---- Prompts Registry ----
app.get('/api/prompts', async () => ({
  prompts: db.listPrompts(),
}));

app.post('/api/prompts', async (req, reply) => {
  const body = (req.body ?? {}) as {
    slug: string;
    name: string;
    description?: string;
    systemTemplate: string;
    userTemplate: string;
    modelHint?: string | null;
    notes?: string;
  };
  if (!body.slug || !body.name || !body.systemTemplate) {
    return reply.code(400).send({ error: 'slug, name, and systemTemplate are required' });
  }
  const created = db.createPrompt({
    slug: body.slug,
    name: body.name,
    description: body.description,
    systemTemplate: body.systemTemplate,
    userTemplate: body.userTemplate ?? '{{query}}',
    modelHint: body.modelHint ?? null,
    notes: body.notes,
  });
  return reply.code(201).send(created);
});

app.post('/api/prompts/:slug/versions', async (req, reply) => {
  const { slug } = req.params as { slug: string };
  const prompt = db.getPromptBySlug(slug) ?? db.getPromptById(slug);
  if (!prompt) return reply.code(404).send({ error: 'Prompt not found' });
  const body = (req.body ?? {}) as {
    systemTemplate: string;
    userTemplate: string;
    modelHint?: string | null;
    notes?: string;
    createdBy?: string;
  };
  const version = db.createPromptVersion(prompt.id, body);
  return reply.code(201).send({ prompt, version });
});

app.post('/api/prompts/:slug/promote', async (req, reply) => {
  const { slug } = req.params as { slug: string };
  const body = (req.body ?? {}) as { version: number };
  if (!body.version) return reply.code(400).send({ error: 'version is required' });
  const updated = db.promotePromptVersion(slug, Number(body.version));
  if (!updated) return reply.code(404).send({ error: 'Prompt or version not found' });
  return { prompt: updated };
});

// ---- Eval Datasets & Runs ----
app.get('/api/evals/datasets', async () => ({
  datasets: db.listEvalDatasets(),
}));

app.get('/api/evals/datasets/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  const ds = db.getEvalDataset(id);
  if (!ds) return reply.code(404).send({ error: 'Dataset not found' });
  return { dataset: ds };
});

app.post('/api/evals/datasets', async (req, reply) => {
  const body = (req.body ?? {}) as {
    name: string;
    description?: string;
    items: Array<{
      inputVars: Record<string, string>;
      expectedContains?: string[];
      expectedRegex?: string | null;
      expectedJsonKeys?: string[];
      label?: string;
    }>;
  };
  if (!body.name || !Array.isArray(body.items) || body.items.length === 0) {
    return reply.code(400).send({ error: 'name and non-empty items array are required' });
  }
  const ds = db.createEvalDataset(body);
  return reply.code(201).send({ dataset: ds });
});

app.get('/api/evals/runs', async () => ({
  runs: db.listEvalRuns(),
}));

app.get('/api/evals/runs/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  const run = db.getEvalRun(id);
  if (!run) return reply.code(404).send({ error: 'Eval run not found' });
  const results = db.getEvalResults(id);
  return { run, results };
});

app.post('/api/evals/runs', async (req, reply) => {
  const body = (req.body ?? {}) as {
    name: string;
    datasetId: string;
    variants: EvalRunVariant[];
  };
  if (!body.name || !body.datasetId || !Array.isArray(body.variants) || body.variants.length === 0) {
    return reply.code(400).send({ error: 'name, datasetId, and non-empty variants are required' });
  }
  const run = db.createEvalRun(body);
  return reply.code(201).send({ run });
});

// ---- Traces & Shadow Comparisons ----
app.get('/api/traces', async (req) => {
  const q = req.query as {
    teamId?: string;
    provider?: string;
    status?: 'ok' | 'error';
    cacheHit?: string;
    fallbackUsed?: string;
    limit?: string;
  };
  const traces = db.listTraces({
    teamId: q.teamId || undefined,
    provider: q.provider || undefined,
    status: q.status === 'ok' || q.status === 'error' ? q.status : undefined,
    cacheHit: q.cacheHit === 'true' ? true : q.cacheHit === 'false' ? false : undefined,
    fallbackUsed: q.fallbackUsed === 'true' ? true : q.fallbackUsed === 'false' ? false : undefined,
    limit: q.limit ? Number(q.limit) : 100,
  });
  return { traces };
});

app.get('/api/shadow', async () => {
  const comparisons = db.listShadowComparisons(100);
  const avgSimilarity = comparisons.length
    ? Number((comparisons.reduce((a, b) => a + b.similarityScore, 0) / comparisons.length).toFixed(3))
    : 0;
  const avgLatencyDeltaMs = comparisons.length
    ? Number((comparisons.reduce((a, b) => a + (b.shadowLatencyMs - b.primaryLatencyMs), 0) / comparisons.length).toFixed(2))
    : 0;
  const avgCostDeltaInr = comparisons.length
    ? Number((comparisons.reduce((a, b) => a + (b.shadowCostInr - b.primaryCostInr), 0) / comparisons.length).toFixed(6))
    : 0;
  return {
    summary: { count: comparisons.length, avgSimilarity, avgLatencyDeltaMs, avgCostDeltaInr },
    comparisons,
  };
});

// ---- Cache & Provider Health ----
app.get('/api/cache/stats', async () => db.getSemanticCacheStats());

app.post('/api/cache/clear', async (req) => {
  const body = (req.body ?? {}) as { teamId?: string };
  const removed = db.clearSemanticCache(body.teamId);
  return { ok: true, removed };
});

app.get('/api/providers/health', async () => ({
  providers: db.listProviderHealth(),
}));

// ---- Reference App: Mock Orders & Live Refund Agent Trigger ----
app.get('/api/orders', async () => ({
  orders: Array.from(createMockOrdersDb().values()),
}));

app.post('/api/agent/refund', async (req, reply) => {
  const body = (req.body ?? {}) as {
    complaint: string;
    model?: string;
    chaosFailProvider?: string;
  };
  if (!body.complaint?.trim()) {
    return reply.code(400).send({ error: 'complaint is required' });
  }
  let supportTeam = db.getTeamBySlug('customer-support');
  if (!supportTeam) {
    supportTeam = db.createTeam({
      name: 'Customer Support',
      slug: 'customer-support',
      routingStrategy: 'cheapest' as RoutingStrategy,
      rpmLimit: 120,
      budgetInr: 1000,
    });
  }
  const { rawKey, keyPrefix, keyHash } = generateApiKey('support');
  db.createApiKey({
    teamId: supportTeam.id,
    name: `ui-agent-${Date.now().toString(36)}`,
    keyPrefix,
    keyHash,
  });

  try {
    const result = await runRefundAgent({
      gatewayUrl: config.gatewayUrl,
      apiKey: rawKey,
      complaint: body.complaint,
      model: body.model ?? 'auto',
      chaosFailProvider: body.chaosFailProvider || undefined,
    });
    return result;
  } catch (err) {
    return reply.code(502).send({ error: (err as Error).message });
  }
});

// ---- Eval Hook Mirror (in case someone hits control-plane directly) ----
if (config.enableEvalHooks) {
  app.post('/api/eval/team', async (req, reply) => {
    const body = (req.body ?? {}) as {
      name?: string;
      rpm?: number;
      budget_inr?: number;
      blocked_topics?: string[];
    };
    const team = db.createTeam({
      name: body.name ?? `Eval Team ${Date.now().toString(36)}`,
      rpmLimit: body.rpm ?? 120,
      budgetInr: body.budget_inr ?? 500,
      blockedTopics: body.blocked_topics ?? [],
    });
    const { rawKey, keyPrefix, keyHash } = generateApiKey(team.slug);
    db.createApiKey({ teamId: team.id, name: 'eval-default-key', keyPrefix, keyHash, rpmLimit: body.rpm ?? null });
    return reply.code(201).send({ api_key: rawKey, team_id: team.id });
  });

  app.get('/api/eval/providers', async () => ({
    providers: db.listProviderHealth().map((p) => p.provider),
  }));
}

const start = async () => {
  await app.listen({ port: config.controlPlanePort, host: '0.0.0.0' });
  console.log(`[control-plane] Listening on http://localhost:${config.controlPlanePort}`);
};

start().catch((err) => {
  console.error('[control-plane] Failed to start:', err);
  process.exit(1);
});
