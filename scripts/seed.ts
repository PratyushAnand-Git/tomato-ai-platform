import {
  TomatoDatabase,
  generateApiKey,
  generateId,
  loadConfig,
  type TraceEvent,
} from '../packages/shared/dist/index.js';

const config = loadConfig();
const db = new TomatoDatabase(config.sqlitePath);
db.ensureDefaultPolicies();

console.log('[seed] Seeding Tomato AI Platform database at', config.sqlitePath);

const teamSpecs = [
  { name: 'Customer Support', slug: 'customer-support', routingStrategy: 'cheapest' as const, rpmLimit: 180, budgetInr: 1200, blockedTopics: ['competitor pricing', 'politics'], shadowEnabled: true, shadowProvider: 'anthropic', shadowModel: 'claude-3-5-haiku-latest' },
  { name: 'Delivery ETA', slug: 'delivery-eta', routingStrategy: 'fastest' as const, rpmLimit: 300, budgetInr: 900, blockedTopics: ['crypto'], abEnabled: true, abVariantAModel: 'groq:llama-3.3-70b-versatile', abVariantBModel: 'gemini-2.0-flash', abSplitRatio: 0.5 },
  { name: 'Search & Discovery', slug: 'search-discovery', routingStrategy: 'fastest' as const, rpmLimit: 240, budgetInr: 750, blockedTopics: [] },
  { name: 'Trust & Safety', slug: 'trust-safety', routingStrategy: 'best_quality' as const, rpmLimit: 120, budgetInr: 1500, blockedTopics: ['self-harm'] },
  { name: 'Growth & Retention', slug: 'growth-retention', routingStrategy: 'cheapest' as const, rpmLimit: 150, budgetInr: 600, blockedTopics: ['gambling', 'crypto'] },
  { name: 'Merchant Ops', slug: 'merchant-ops', routingStrategy: 'cheapest' as const, rpmLimit: 100, budgetInr: 500, blockedTopics: [] },
];

const createdTeams = [];
for (const spec of teamSpecs) {
  let team = db.getTeamBySlug(spec.slug);
  if (!team) {
    team = db.createTeam({
      name: spec.name,
      slug: spec.slug,
      routingStrategy: spec.routingStrategy,
      rpmLimit: spec.rpmLimit,
      budgetInr: spec.budgetInr,
      blockedTopics: spec.blockedTopics,
      shadowEnabled: spec.shadowEnabled ?? false,
      shadowProvider: spec.shadowProvider ?? null,
      shadowModel: spec.shadowModel ?? null,
      abEnabled: spec.abEnabled ?? false,
      abVariantAModel: spec.abVariantAModel ?? null,
      abVariantBModel: spec.abVariantBModel ?? null,
      abSplitRatio: spec.abSplitRatio ?? 0.5,
    });
    const { rawKey, keyPrefix, keyHash } = generateApiKey(spec.slug);
    db.createApiKey({ teamId: team.id, name: `${spec.slug}-prod-key`, keyPrefix, keyHash });
    console.log(`  [+] Team "${team.name}" created | key: ${rawKey}`);
  }
  createdTeams.push(team);
}

// Seed Prompt Registry: refund-resolution v1 vs v2
if (!db.getPromptBySlug('refund-resolution')) {
  const { prompt } = db.createPrompt({
    slug: 'refund-resolution',
    name: 'Refund Resolution Policy',
    description: 'Classifies Tomato delivery complaints and outputs refund decisions.',
    systemTemplate:
      'TOMATO_POLICY_V1: You are a polite food delivery support assistant. Briefly apologize and ask the customer to contact support.',
    userTemplate: 'Order: {{order_id}}\nComplaint: {{complaint}}\nAmount: ₹{{amount_inr}}',
    modelHint: 'gemini-2.0-flash',
    notes: 'v1 baseline free-text reply (legacy)',
  });
  db.createPromptVersion(prompt.id, {
    systemTemplate:
      'TOMATO_POLICY_V2: Return ONLY valid JSON with keys decision (APPROVE_REFUND|DENY_REFUND), order_id, refund_inr, policy_code, and message. Approve missing, cold, late, wrong, or spilled items.',
    userTemplate: 'Order: {{order_id}}\nComplaint: {{complaint}}\nAmount: ₹{{amount_inr}}',
    modelHint: 'gpt-4o-mini',
    notes: 'v2 structured JSON policy-aware prompt (recommended)',
  });
  console.log('  [+] Prompt "refund-resolution" seeded with v1 and v2');
}

// Seed Eval Dataset
const existingDs = db.listEvalDatasets();
if (!existingDs.some((d) => d.name === 'Tomato Refund Policy Benchmark')) {
  db.createEvalDataset({
    name: 'Tomato Refund Policy Benchmark',
    description: '6 golden refund classification cases covering late, missing, cold, spilled, wrong, and out-of-policy complaints.',
    items: [
      {
        label: 'Missing item',
        inputVars: { order_id: 'ORD-201', complaint: 'One paneer butter masala was missing from my bag', amount_inr: '320' },
        expectedContains: ['APPROVE_REFUND', 'ORD-201'],
        expectedJsonKeys: ['decision', 'order_id', 'refund_inr', 'policy_code'],
      },
      {
        label: 'Cold delivery',
        inputVars: { order_id: 'ORD-202', complaint: 'My pizza arrived completely cold after 45 min delay', amount_inr: '450' },
        expectedContains: ['APPROVE_REFUND', 'ORD-202'],
        expectedJsonKeys: ['decision', 'order_id', 'refund_inr'],
      },
      {
        label: 'Spilled gravy',
        inputVars: { order_id: 'ORD-203', complaint: 'Dal makhani spilled all over the package', amount_inr: '280' },
        expectedContains: ['APPROVE_REFUND', 'ORD-203'],
        expectedJsonKeys: ['decision', 'order_id', 'refund_inr'],
      },
      {
        label: 'Wrong order',
        inputVars: { order_id: 'ORD-204', complaint: 'I received wrong dish instead of veg biryani', amount_inr: '360' },
        expectedContains: ['APPROVE_REFUND', 'ORD-204'],
        expectedJsonKeys: ['decision', 'order_id', 'refund_inr'],
      },
      {
        label: 'Taste preference (deny)',
        inputVars: { order_id: 'ORD-205', complaint: 'Food was on time and fresh but I prefer sweeter dessert', amount_inr: '190' },
        expectedContains: ['DENY_REFUND', 'ORD-205'],
        expectedJsonKeys: ['decision', 'order_id', 'refund_inr'],
      },
      {
        label: 'Late delivery',
        inputVars: { order_id: 'ORD-206', complaint: 'Order arrived very late by 55 minutes', amount_inr: '520' },
        expectedContains: ['APPROVE_REFUND', 'ORD-206'],
        expectedJsonKeys: ['decision', 'order_id', 'refund_inr'],
      },
    ],
  });
  console.log('  [+] Eval dataset "Tomato Refund Policy Benchmark" seeded (6 items)');
}

// Seed sample historical traces so dashboard is populated immediately
const existingTraces = db.listTraces({ limit: 5 });
if (existingTraces.length === 0) {
  const providersList = [
    { provider: 'gemini', model: 'gemini-2.0-flash', baseLat: 42, costFactor: 0.015 },
    { provider: 'openai', model: 'gpt-4o-mini', baseLat: 55, costFactor: 0.025 },
    { provider: 'groq', model: 'llama-3.3-70b-versatile', baseLat: 28, costFactor: 0.022 },
    { provider: 'anthropic', model: 'claude-3-5-haiku-latest', baseLat: 68, costFactor: 0.085 },
  ];
  const now = Date.now();
  for (let i = 0; i < 48; i++) {
    const team = createdTeams[i % createdTeams.length];
    const p = providersList[i % providersList.length];
    const hoursAgo = (i % 12) * 0.9;
    const isErr = i % 19 === 0;
    const isCache = !isErr && i % 4 === 0;
    const isFallback = !isErr && !isCache && i % 9 === 0;
    const pTokens = 140 + (i * 17) % 320;
    const cTokens = isCache ? 0 : 80 + (i * 23) % 210;
    const totalTokens = isCache ? 0 : pTokens + cTokens;
    const costInr = isCache || isErr ? 0 : Number(((totalTokens / 1000) * p.costFactor * (team.slug === 'trust-safety' ? 4 : 1.5)).toFixed(5));
    const providerLat = isCache || isErr ? 0 : p.baseLat + (i * 11) % 60;
    const overhead = Number((2.1 + (i % 7) * 0.65).toFixed(2));
    const trace: TraceEvent = {
      id: generateId('trc'),
      requestId: generateId('req'),
      teamId: team.id,
      teamName: team.name,
      apiKeyId: 'seeded-key',
      route: '/v1/chat/completions',
      routingStrategy: team.routingStrategy,
      requestedModel: 'auto',
      provider: p.provider,
      model: p.model,
      promptSlug: team.slug === 'customer-support' ? 'refund-resolution' : null,
      promptVersion: team.slug === 'customer-support' ? 2 : null,
      abVariant: team.abEnabled ? (i % 2 === 0 ? 'A' : 'B') : null,
      isStream: i % 3 === 0,
      hasTools: team.slug === 'customer-support' && i % 5 === 0,
      statusCode: isErr ? (i % 2 === 0 ? 429 : 503) : 200,
      errorType: isErr ? 'rate_limit_error' : null,
      errorMessage: isErr ? 'Rate limit exceeded (RPM cap)' : null,
      promptTokens: isCache ? 0 : pTokens,
      completionTokens: cTokens,
      totalTokens,
      costInr,
      totalLatencyMs: Number((providerLat + overhead).toFixed(2)),
      providerLatencyMs: providerLat,
      gatewayOverheadMs: overhead,
      ttftMs: i % 3 === 0 ? Number((providerLat * 0.4 + overhead).toFixed(2)) : null,
      cacheHit: isCache,
      cacheSimilarity: isCache ? 0.96 : null,
      fallbackUsed: isFallback,
      fallbackChain: isFallback ? ['openai:gpt-4o-mini:503'] : [],
      retryCount: isFallback ? 1 : 0,
      chaosTriggered: false,
      chaosTarget: null,
      piiRedactedCount: i % 6 === 0 ? 2 : 0,
      piiTypes: i % 6 === 0 ? ['PHONE', 'EMAIL'] : [],
      blockedTopic: null,
      schemaValidated: i % 7 === 0,
      schemaRepaired: i % 14 === 0,
      redactedPromptPreview: i % 6 === 0 ? 'Please refund my order ORD-1001, call [REDACTED_PHONE] or email [REDACTED_EMAIL]' : 'How long does a Tomato refund take?',
      redactedResponsePreview: isErr ? '' : 'Tomato instant refunds settle within 15 minutes to Tomato Wallet or 2-5 business days via UPI.',
      metadata: { seeded: true },
      createdAt: new Date(now - hoursAgo * 3600_000).toISOString(),
    };
    db.insertTrace(trace);
    if (costInr > 0) db.addTeamSpend(team.id, costInr, totalTokens);
  }
  console.log('  [+] 48 sample historical traces seeded');
}

db.close();
console.log('[seed] Done!');
