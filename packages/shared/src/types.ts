export type RoutingStrategy = 'cheapest' | 'fastest' | 'best_quality';

export interface RouteTarget {
  provider: string;
  model: string;
  priority: number;
  weight?: number;
}

export interface RoutingPolicy {
  id: string;
  name: string;
  strategy: RoutingStrategy;
  targets: RouteTarget[];
  maxRetries: number;
  timeoutMs: number;
  shadowTarget?: { provider: string; model: string; sampleRate: number } | null;
  abExperiment?: {
    enabled: boolean;
    variantA: { name: string; provider: string; model: string; weight: number };
    variantB: { name: string; provider: string; model: string; weight: number };
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface Team {
  id: string;
  name: string;
  slug: string;
  routingPolicyId: string;
  routingStrategy: RoutingStrategy;
  rpmLimit: number;
  budgetInr: number;
  budgetTokens: number;
  spentInr: number;
  spentTokens: number;
  blockedTopics: string[];
  cacheEnabled: boolean;
  cacheThreshold: number;
  cacheTtlSeconds: number;
  shadowEnabled: boolean;
  shadowProvider: string | null;
  shadowModel: string | null;
  shadowSampleRate: number;
  abEnabled: boolean;
  abVariantAModel: string | null;
  abVariantBModel: string | null;
  abSplitRatio: number; // 0..1 fraction routed to B
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ApiKey {
  id: string;
  teamId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  rpmLimit: number | null; // overrides team rpm if set
  isActive: boolean;
  lastUsedAt: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export interface Prompt {
  id: string;
  slug: string;
  name: string;
  description: string;
  teamId: string | null;
  activeVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface PromptVersion {
  id: string;
  promptId: string;
  version: number;
  systemTemplate: string;
  userTemplate: string;
  variables: string[];
  modelHint: string | null;
  notes: string;
  createdBy: string;
  createdAt: string;
}

export interface EvalDataset {
  id: string;
  name: string;
  description: string;
  createdAt: string;
}

export interface EvalDatasetItem {
  id: string;
  datasetId: string;
  inputVars: Record<string, string>;
  expectedContains: string[];
  expectedRegex: string | null;
  expectedJsonKeys: string[];
  label: string;
}

export interface EvalRunVariant {
  promptSlug: string;
  promptVersion: number;
  model: string;
  provider?: string;
}

export interface EvalRun {
  id: string;
  name: string;
  datasetId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  variants: EvalRunVariant[];
  summary: EvalVariantSummary[];
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface EvalVariantSummary {
  variantKey: string;
  promptSlug: string;
  promptVersion: number;
  model: string;
  totalItems: number;
  passedItems: number;
  accuracy: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  totalCostInr: number;
  avgCostInr: number;
  avgTokens: number;
}

export interface EvalResult {
  id: string;
  runId: string;
  itemId: string;
  variantKey: string;
  promptSlug: string;
  promptVersion: number;
  model: string;
  provider: string;
  renderedPrompt: string;
  output: string;
  passed: boolean;
  score: number;
  reason: string;
  latencyMs: number;
  tokens: number;
  costInr: number;
  createdAt: string;
}

export interface ToolFunctionDef {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface ToolDefinition {
  type: 'function';
  function: ToolFunctionDef;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<{ type: string; text?: string }> | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ResponseFormat {
  type: 'text' | 'json_object' | 'json_schema';
  json_schema?: {
    name: string;
    strict?: boolean;
    schema: Record<string, unknown>;
  };
}

export interface ChatCompletionRequest {
  model?: string;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stream?: boolean;
  tools?: ToolDefinition[];
  tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };
  response_format?: ResponseFormat;
  user?: string;
  metadata?: Record<string, unknown>;
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ChatCompletionChoice {
  index: number;
  message: {
    role: 'assistant';
    content: string | null;
    tool_calls?: ToolCall[];
  };
  finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;
}

export interface ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage: TokenUsage;
  tomato?: {
    trace_id: string;
    provider: string;
    requested_model: string;
    routing_strategy: RoutingStrategy;
    cache_hit: boolean;
    cache_similarity?: number;
    fallback_used: boolean;
    fallback_chain: string[];
    pii_redacted_count: number;
    schema_repaired: boolean;
    cost_inr: number;
    latency_ms: number;
    provider_latency_ms: number;
    gateway_overhead_ms: number;
    prompt_slug?: string;
    prompt_version?: number;
    ab_variant?: string;
  };
}

export interface TraceEvent {
  id: string;
  requestId: string;
  teamId: string;
  teamName: string;
  apiKeyId: string;
  route: string;
  routingStrategy: RoutingStrategy;
  requestedModel: string;
  provider: string;
  model: string;
  promptSlug: string | null;
  promptVersion: number | null;
  abVariant: string | null;
  isStream: boolean;
  hasTools: boolean;
  statusCode: number;
  errorType: string | null;
  errorMessage: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costInr: number;
  totalLatencyMs: number;
  providerLatencyMs: number;
  gatewayOverheadMs: number;
  ttftMs: number | null;
  cacheHit: boolean;
  cacheSimilarity: number | null;
  fallbackUsed: boolean;
  fallbackChain: string[];
  retryCount: number;
  chaosTriggered: boolean;
  chaosTarget: string | null;
  piiRedactedCount: number;
  piiTypes: string[];
  blockedTopic: string | null;
  schemaValidated: boolean;
  schemaRepaired: boolean;
  redactedPromptPreview: string;
  redactedResponsePreview: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ShadowComparison {
  id: string;
  traceId: string;
  teamId: string;
  primaryProvider: string;
  primaryModel: string;
  primaryLatencyMs: number;
  primaryCostInr: number;
  primaryOutputPreview: string;
  shadowProvider: string;
  shadowModel: string;
  shadowLatencyMs: number;
  shadowCostInr: number;
  shadowOutputPreview: string;
  similarityScore: number;
  shadowError: string | null;
  createdAt: string;
}

export interface CircuitBreakerSnapshot {
  provider: string;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalRequests: number;
  totalFailures: number;
  lastFailureAt: string | null;
  openedAt: string | null;
  nextAttemptAt: string | null;
  updatedAt: string;
}
