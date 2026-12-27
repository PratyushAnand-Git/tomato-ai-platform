import {
  calculateCostInr,
  textJaccardSimilarity,
  type ChatCompletionRequest,
  type TomatoDatabase,
} from '@tomato/shared';
import type { ProviderAdapter } from '@tomato/providers';

export function dispatchShadowRequest(opts: {
  db: TomatoDatabase;
  providers: Map<string, ProviderAdapter>;
  traceId: string;
  teamId: string;
  shadowProvider: string;
  shadowModel: string;
  request: ChatCompletionRequest;
  primaryProvider: string;
  primaryModel: string;
  primaryLatencyMs: number;
  primaryCostInr: number;
  primaryOutput: string;
  timeoutMs: number;
  usdToInr: number;
}): void {
  const adapter = opts.providers.get(opts.shadowProvider);
  if (!adapter) return;

  setImmediate(async () => {
    const start = performance.now();
    try {
      const resp = await adapter.chat({ ...opts.request, stream: false }, opts.shadowModel, opts.timeoutMs);
      const shadowLatencyMs = Number((performance.now() - start).toFixed(2));
      const shadowOutput = resp.choices?.[0]?.message?.content ?? '';
      const shadowCostInr = calculateCostInr(
        opts.shadowProvider,
        opts.shadowModel,
        resp.usage?.prompt_tokens ?? 0,
        resp.usage?.completion_tokens ?? 0,
        opts.usdToInr
      );
      opts.db.insertShadowComparison({
        traceId: opts.traceId,
        teamId: opts.teamId,
        primaryProvider: opts.primaryProvider,
        primaryModel: opts.primaryModel,
        primaryLatencyMs: opts.primaryLatencyMs,
        primaryCostInr: opts.primaryCostInr,
        primaryOutputPreview: opts.primaryOutput.slice(0, 300),
        shadowProvider: opts.shadowProvider,
        shadowModel: opts.shadowModel,
        shadowLatencyMs,
        shadowCostInr,
        shadowOutputPreview: shadowOutput.slice(0, 300),
        similarityScore: textJaccardSimilarity(opts.primaryOutput, shadowOutput),
        shadowError: null,
      });
    } catch (err) {
      const shadowLatencyMs = Number((performance.now() - start).toFixed(2));
      opts.db.insertShadowComparison({
        traceId: opts.traceId,
        teamId: opts.teamId,
        primaryProvider: opts.primaryProvider,
        primaryModel: opts.primaryModel,
        primaryLatencyMs: opts.primaryLatencyMs,
        primaryCostInr: opts.primaryCostInr,
        primaryOutputPreview: opts.primaryOutput.slice(0, 300),
        shadowProvider: opts.shadowProvider,
        shadowModel: opts.shadowModel,
        shadowLatencyMs,
        shadowCostInr: 0,
        shadowOutputPreview: '',
        similarityScore: 0,
        shadowError: (err as Error).message,
      });
    }
  });
}
