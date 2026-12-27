export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string | { message?: string } }).error?.toString() ?? `HTTP ${res.status}`);
  }
  return data as T;
}

export interface OverviewPayload {
  analytics: {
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
  };
  providerHealth: Array<{
    provider: string;
    state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
    consecutiveFailures: number;
    totalRequests: number;
    totalFailures: number;
  }>;
  cacheStats: {
    entries: number;
    totalHits: number;
    byTeam: Array<{ teamId: string; entries: number; hits: number }>;
  };
  queueStats: { pending: number; done: number; deadLetter: number };
  teamCount: number;
  shadowCount: number;
}

export interface TeamRecord {
  id: string;
  name: string;
  slug: string;
  routingStrategy: 'cheapest' | 'fastest' | 'best_quality';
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
  abSplitRatio: number;
  isActive: boolean;
  keys: Array<{
    id: string;
    name: string;
    keyPrefix: string;
    rpmLimit: number | null;
    isActive: boolean;
    lastUsedAt: string | null;
  }>;
}

export interface TraceRecord {
  id: string;
  teamId: string;
  teamName: string;
  requestedModel: string;
  provider: string;
  model: string;
  routingStrategy: string;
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
  cacheHit: boolean;
  cacheSimilarity: number | null;
  fallbackUsed: boolean;
  fallbackChain: string[];
  chaosTriggered: boolean;
  chaosTarget: string | null;
  piiRedactedCount: number;
  piiTypes: string[];
  blockedTopic: string | null;
  schemaRepaired: boolean;
  redactedPromptPreview: string;
  redactedResponsePreview: string;
  createdAt: string;
}

export function formatInr(val: number): string {
  if (val === 0) return '₹0.00';
  if (val < 0.01) return `₹${val.toFixed(5)}`;
  if (val < 1) return `₹${val.toFixed(4)}`;
  return `₹${val.toFixed(2)}`;
}
