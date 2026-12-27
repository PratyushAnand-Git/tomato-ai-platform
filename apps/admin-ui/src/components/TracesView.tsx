import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { apiFetch, formatInr, type TraceRecord } from '../api.ts';

export function TracesView() {
  const [traces, setTraces] = useState<TraceRecord[]>([]);
  const [statusFilter, setStatusFilter] = useState('');
  const [providerFilter, setProviderFilter] = useState('');
  const [cacheFilter, setCacheFilter] = useState('');
  const [selected, setSelected] = useState<TraceRecord | null>(null);

  async function loadTraces() {
    const params = new URLSearchParams({ limit: '100' });
    if (statusFilter) params.set('status', statusFilter);
    if (providerFilter) params.set('provider', providerFilter);
    if (cacheFilter) params.set('cacheHit', cacheFilter);
    const res = await apiFetch<{ traces: TraceRecord[] }>(`/api/traces?${params.toString()}`);
    setTraces(res.traces);
  }

  useEffect(() => {
    loadTraces();
  }, [statusFilter, providerFilter, cacheFilter]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <select className="input w-36 py-1.5 text-xs" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          <option value="">All status</option>
          <option value="ok">2xx success</option>
          <option value="error">Errors</option>
        </select>
        <select className="input w-36 py-1.5 text-xs" value={providerFilter} onChange={(e) => setProviderFilter(e.target.value)}>
          <option value="">All providers</option>
          <option value="gemini">gemini</option>
          <option value="groq">groq</option>
          <option value="openai">openai</option>
          <option value="anthropic">anthropic</option>
        </select>
        <select className="input w-36 py-1.5 text-xs" value={cacheFilter} onChange={(e) => setCacheFilter(e.target.value)}>
          <option value="">All cache</option>
          <option value="true">Cache hit</option>
          <option value="false">Cache miss</option>
        </select>
        <button className="btn-secondary py-1.5 text-xs ml-auto" onClick={loadTraces}>
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      </div>

      <div className="card p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs font-medium text-zinc-400 border-b border-zinc-100 bg-zinc-50/70">
                <th className="px-5 py-3.5">Time</th>
                <th className="px-3 py-3.5">Team</th>
                <th className="px-3 py-3.5">Model</th>
                <th className="px-3 py-3.5">Status</th>
                <th className="px-3 py-3.5">Tags</th>
                <th className="px-3 py-3.5">Tokens</th>
                <th className="px-3 py-3.5">Latency</th>
                <th className="px-5 py-3.5 text-right">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {traces.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-5 py-12 text-center text-zinc-400 text-sm">
                    No traces match the current filters.
                  </td>
                </tr>
              ) : (
                traces.map((t) => (
                  <tr key={t.id} onClick={() => setSelected(t)} className="hover:bg-zinc-50 cursor-pointer transition-colors">
                    <td className="px-5 py-3 text-xs text-zinc-500 font-mono whitespace-nowrap">
                      {new Date(t.createdAt).toLocaleTimeString()}
                    </td>
                    <td className="px-3 py-3 text-xs font-medium text-zinc-900 whitespace-nowrap">{t.teamName}</td>
                    <td className="px-3 py-3 text-xs font-mono text-zinc-600 whitespace-nowrap">
                      {t.provider} / {t.model}
                    </td>
                    <td className="px-3 py-3">
                      <span className={`badge ${t.statusCode < 400 ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                        {t.statusCode}
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex flex-wrap gap-1">
                        {t.cacheHit && <span className="badge bg-zinc-100 text-zinc-700">cache</span>}
                        {t.fallbackUsed && <span className="badge bg-amber-50 text-amber-700">fallback</span>}
                        {t.piiRedactedCount > 0 && <span className="badge bg-rose-50 text-rose-700">pii×{t.piiRedactedCount}</span>}
                        {t.hasTools && <span className="badge bg-sky-50 text-sky-700">tools</span>}
                      </div>
                    </td>
                    <td className="px-3 py-3 text-xs text-zinc-600 tabular-nums">{t.totalTokens}</td>
                    <td className="px-3 py-3 text-xs text-zinc-600 tabular-nums whitespace-nowrap">
                      {t.totalLatencyMs} ms
                    </td>
                    <td className="px-5 py-3 text-right text-xs font-medium text-zinc-900 tabular-nums whitespace-nowrap">
                      {formatInr(t.costInr)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {selected && (
        <div className="fixed inset-0 bg-zinc-900/30 backdrop-blur-[2px] z-50 flex items-center justify-center p-4" onClick={() => setSelected(null)}>
          <div className="bg-white border border-zinc-200 rounded-2xl shadow-2xl max-w-2xl w-full max-h-[85vh] overflow-y-auto p-6 space-y-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-semibold text-zinc-900">Trace details</h3>
                <code className="text-xs text-zinc-400 font-mono">{selected.id}</code>
              </div>
              <button className="text-zinc-400 hover:text-zinc-900" onClick={() => setSelected(null)}>
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
              <div className="bg-zinc-50 rounded-xl p-3">
                <span className="text-zinc-400 block mb-0.5">Provider</span>
                <span className="font-mono font-medium text-zinc-900">{selected.provider}</span>
              </div>
              <div className="bg-zinc-50 rounded-xl p-3">
                <span className="text-zinc-400 block mb-0.5">Strategy</span>
                <span className="font-medium text-zinc-900">{selected.routingStrategy}</span>
              </div>
              <div className="bg-zinc-50 rounded-xl p-3">
                <span className="text-zinc-400 block mb-0.5">Cost</span>
                <span className="font-semibold text-zinc-900">{formatInr(selected.costInr)}</span>
              </div>
              <div className="bg-zinc-50 rounded-xl p-3">
                <span className="text-zinc-400 block mb-0.5">Overhead / Total</span>
                <span className="font-medium text-zinc-900">{selected.gatewayOverheadMs} / {selected.totalLatencyMs} ms</span>
              </div>
            </div>

            {selected.fallbackChain.length > 0 && (
              <div className="text-xs bg-amber-50 border border-amber-200 rounded-xl p-3.5 text-amber-900">
                <strong>Fallback chain:</strong> {selected.fallbackChain.join(' → ')} → {selected.provider}:{selected.model}
              </div>
            )}

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-zinc-500">Prompt (PII redacted)</p>
              <pre className="text-xs bg-zinc-50 border border-zinc-200/80 rounded-xl p-3.5 whitespace-pre-wrap text-zinc-800">
                {selected.redactedPromptPreview || '(empty)'}
              </pre>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-zinc-500">Response (PII redacted)</p>
              <pre className="text-xs bg-zinc-50 border border-zinc-200/80 rounded-xl p-3.5 whitespace-pre-wrap text-zinc-800">
                {selected.errorMessage || selected.redactedResponsePreview || '(empty)'}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
