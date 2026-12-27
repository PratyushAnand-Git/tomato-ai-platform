import { useEffect, useState } from 'react';
import { apiFetch, formatInr, type OverviewPayload } from '../api.ts';

interface PolicyItem {
  id: string;
  name: string;
  strategy: string;
  maxRetries: number;
  timeoutMs: number;
  targets: Array<{ provider: string; model: string; priority: number }>;
}

interface ShadowPayload {
  summary: { count: number; avgSimilarity: number; avgLatencyDeltaMs: number; avgCostDeltaInr: number };
  comparisons: Array<{
    id: string;
    primaryModel: string;
    primaryLatencyMs: number;
    primaryCostInr: number;
    shadowModel: string;
    shadowLatencyMs: number;
    shadowCostInr: number;
    shadowOutputPreview: string;
    similarityScore: number;
    shadowError: string | null;
  }>;
}

export function RoutingShadowView({ overview }: { overview: OverviewPayload }) {
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [shadow, setShadow] = useState<ShadowPayload | null>(null);

  useEffect(() => {
    Promise.all([
      apiFetch<{ policies: PolicyItem[] }>('/api/policies'),
      apiFetch<ShadowPayload>('/api/shadow'),
    ]).then(([p, s]) => {
      setPolicies(p.policies);
      setShadow(s);
    });
  }, []);

  return (
    <div className="space-y-8">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {policies.map((pol) => (
          <div key={pol.id} className="card space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-900">{pol.name}</h3>
              <span className="badge bg-zinc-100 text-zinc-700">{pol.strategy}</span>
            </div>
            <p className="text-xs text-zinc-400">
              {pol.maxRetries} retries · {(pol.timeoutMs / 1000).toFixed(0)}s timeout
            </p>
            <div className="divide-y divide-zinc-100">
              {pol.targets.map((t) => (
                <div key={`${t.provider}-${t.model}`} className="py-2 flex items-center justify-between text-xs">
                  <span className="text-zinc-800 font-mono">
                    <span className="text-zinc-400 mr-2">{t.priority}</span>
                    {t.model}
                  </span>
                  <span className="capitalize text-zinc-500">{t.provider}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="card space-y-4">
        <h3 className="text-sm font-semibold text-zinc-900">A/B routing online metrics</h3>
        {overview.analytics.byAbVariant.length === 0 ? (
          <p className="text-sm text-zinc-400">Enable A/B routing on any team to compare variants live.</p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {overview.analytics.byAbVariant.map((v) => (
              <div key={v.variant} className="rounded-xl bg-zinc-50 border border-zinc-200/70 p-4 flex items-center justify-between">
                <div>
                  <span className="badge bg-white border border-zinc-200 text-zinc-700 mb-1.5">Variant {v.variant}</span>
                  <p className="text-base font-semibold text-zinc-900">{v.requests} requests</p>
                  <p className="text-xs text-zinc-500 mt-0.5">{v.errorRate}% error rate · {v.avgTokens} avg tokens</p>
                </div>
                <div className="text-right">
                  <p className="text-sm font-semibold text-zinc-900 tabular-nums">{v.avgLatencyMs} ms</p>
                  <p className="text-xs text-zinc-500 tabular-nums mt-0.5">{formatInr(v.avgCostInr)} / req</p>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-zinc-900">Shadow traffic comparison</h3>
            <p className="text-xs text-zinc-400 mt-0.5">Async candidate model evaluations mirrored off the hot path</p>
          </div>
          {shadow && (
            <div className="flex gap-5 text-xs text-zinc-500">
              <span>Samples <strong className="text-zinc-900 ml-1">{shadow.summary.count}</strong></span>
              <span>Similarity <strong className="text-zinc-900 ml-1">{(shadow.summary.avgSimilarity * 100).toFixed(1)}%</strong></span>
              <span>Latency Δ <strong className="text-zinc-900 ml-1">{shadow.summary.avgLatencyDeltaMs > 0 ? '+' : ''}{shadow.summary.avgLatencyDeltaMs} ms</strong></span>
            </div>
          )}
        </div>

        {!shadow || shadow.comparisons.length === 0 ? (
          <p className="text-sm text-zinc-400 py-4">No shadow comparisons yet. Toggle Shadow on a team and send requests.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-zinc-400 border-b border-zinc-100">
                  <th className="pb-3">Primary</th>
                  <th className="pb-3">Shadow</th>
                  <th className="pb-3">Similarity</th>
                  <th className="pb-3">Latency</th>
                  <th className="pb-3">Cost</th>
                  <th className="pb-3">Preview</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {shadow.comparisons.slice(0, 15).map((c) => (
                  <tr key={c.id}>
                    <td className="py-3 font-mono text-zinc-800">{c.primaryModel}</td>
                    <td className="py-3 font-mono text-zinc-600">{c.shadowModel}</td>
                    <td className="py-3">
                      <span className="badge bg-zinc-100 text-zinc-800">{(c.similarityScore * 100).toFixed(1)}%</span>
                    </td>
                    <td className="py-3 text-zinc-600 tabular-nums">{c.primaryLatencyMs} vs {c.shadowLatencyMs} ms</td>
                    <td className="py-3 text-zinc-600 tabular-nums">{formatInr(c.primaryCostInr)} vs {formatInr(c.shadowCostInr)}</td>
                    <td className="py-3 max-w-xs text-zinc-500 truncate">{c.shadowError || c.shadowOutputPreview}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
