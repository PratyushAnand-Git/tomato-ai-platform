import { useEffect, useState } from 'react';
import { Check, Play, Rocket } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { apiFetch, formatInr } from '../api.ts';

interface PromptItem {
  id: string;
  slug: string;
  name: string;
  description: string;
  activeVersion: number;
  versions: Array<{
    id: string;
    version: number;
    systemTemplate: string;
    variables: string[];
    notes: string;
  }>;
}

interface EvalDataset {
  id: string;
  name: string;
  itemCount: number;
}

interface EvalRun {
  id: string;
  name: string;
  status: string;
  summary: Array<{
    variantKey: string;
    accuracy: number;
    passedItems: number;
    totalItems: number;
    avgLatencyMs: number;
    p95LatencyMs: number;
    totalCostInr: number;
  }>;
}

export function PromptsEvalsView() {
  const [prompts, setPrompts] = useState<PromptItem[]>([]);
  const [datasets, setDatasets] = useState<EvalDataset[]>([]);
  const [runs, setRuns] = useState<EvalRun[]>([]);
  const [launching, setLaunching] = useState(false);

  async function loadAll() {
    const [p, d, r] = await Promise.all([
      apiFetch<{ prompts: PromptItem[] }>('/api/prompts'),
      apiFetch<{ datasets: EvalDataset[] }>('/api/evals/datasets'),
      apiFetch<{ runs: EvalRun[] }>('/api/evals/runs'),
    ]);
    setPrompts(p.prompts);
    setDatasets(d.datasets);
    setRuns(r.runs);
  }

  useEffect(() => {
    loadAll();
    const id = setInterval(loadAll, 3000);
    return () => clearInterval(id);
  }, []);

  async function handlePromote(slug: string, version: number) {
    await apiFetch(`/api/prompts/${slug}/promote`, { method: 'POST', body: JSON.stringify({ version }) });
    loadAll();
  }

  async function handleLaunchEval() {
    const prompt = prompts.find((p) => p.versions.length >= 2) ?? prompts[0];
    const ds = datasets[0];
    if (!prompt || !ds) return;
    setLaunching(true);
    try {
      await apiFetch('/api/evals/runs', {
        method: 'POST',
        body: JSON.stringify({
          name: `${prompt.slug} v1 vs v2`,
          datasetId: ds.id,
          variants: [
            { promptSlug: prompt.slug, promptVersion: 1, model: 'gemini-3.5-flash-lite' },
            { promptSlug: prompt.slug, promptVersion: 1, model: 'openai/gpt-oss-20b' },
            { promptSlug: prompt.slug, promptVersion: 2, model: 'gemini-3.5-flash-lite' },
            { promptSlug: prompt.slug, promptVersion: 2, model: 'openai/gpt-oss-20b' },
          ],
        }),
      });
      loadAll();
    } finally {
      setLaunching(false);
    }
  }

  const latestCompleted = runs.find((r) => r.status === 'completed' && r.summary.length > 0);

  return (
    <div className="space-y-8">
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {prompts.map((p) => (
          <div key={p.id} className="card space-y-5">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-semibold text-zinc-900">{p.name}</h3>
                <p className="text-xs text-zinc-500 mt-1">{p.description}</p>
              </div>
              <span className="badge bg-emerald-50 text-emerald-700 border border-emerald-200">
                v{p.activeVersion} live
              </span>
            </div>

            <div className="space-y-3">
              {p.versions.map((v) => {
                const isActive = v.version === p.activeVersion;
                return (
                  <div
                    key={v.id}
                    className={`rounded-xl border p-4 ${isActive ? 'border-emerald-200 bg-emerald-50/40' : 'border-zinc-200/80 bg-zinc-50/50'}`}
                  >
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-zinc-900 mr-1">v{v.version}</span>
                        {v.variables.map((vr) => (
                          <code key={vr} className="text-[11px] px-1.5 py-0.5 rounded-md bg-white border border-zinc-200 text-zinc-600">{`{{${vr}}}`}</code>
                        ))}
                      </div>
                      {isActive ? (
                        <span className="text-xs font-medium text-emerald-700 flex items-center gap-1">
                          <Check className="w-3.5 h-3.5" /> Active
                        </span>
                      ) : (
                        <button
                          onClick={() => handlePromote(p.slug, v.version)}
                          className="text-xs font-medium px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-white flex items-center gap-1 transition-colors"
                        >
                          <Rocket className="w-3 h-3" /> Promote
                        </button>
                      )}
                    </div>
                    <p className="text-xs text-zinc-600 font-mono leading-relaxed">{v.systemTemplate}</p>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="card space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-zinc-900">Evaluation runs</h3>
            <p className="text-xs text-zinc-500 mt-0.5">Compare prompt v1 vs v2 across Gemini and Groq on accuracy, latency, and cost</p>
          </div>
          <button className="btn-primary" onClick={handleLaunchEval} disabled={launching || datasets.length === 0}>
            <Play className="w-3.5 h-3.5" /> Run v1 vs v2 eval
          </button>
        </div>

        {latestCompleted && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="h-60">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={latestCompleted.summary}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                  <XAxis dataKey="variantKey" axisLine={false} tickLine={false} tick={{ fill: '#71717a', fontSize: 10 }} />
                  <YAxis axisLine={false} tickLine={false} tick={{ fill: '#71717a', fontSize: 11 }} domain={[0, 100]} unit="%" />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#fff',
                      border: '1px solid #e4e4e7',
                      borderRadius: 12,
                      boxShadow: '0 4px 16px rgba(0,0,0,0.06)',
                      fontSize: 12,
                    }}
                  />
                  <Bar dataKey="accuracy" fill="#18181b" radius={[8, 8, 0, 0]} name="Accuracy %" />
                </BarChart>
              </ResponsiveContainer>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-zinc-400 border-b border-zinc-100">
                    <th className="pb-3">Variant</th>
                    <th className="pb-3">Accuracy</th>
                    <th className="pb-3">Avg / p95</th>
                    <th className="pb-3 text-right">Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100">
                  {latestCompleted.summary.map((s) => (
                    <tr key={s.variantKey}>
                      <td className="py-3 font-mono text-zinc-800">{s.variantKey}</td>
                      <td className="py-3 font-medium text-zinc-900">{s.accuracy}% ({s.passedItems}/{s.totalItems})</td>
                      <td className="py-3 text-zinc-600 tabular-nums">{s.avgLatencyMs} / {s.p95LatencyMs} ms</td>
                      <td className="py-3 text-right text-zinc-900 tabular-nums">{formatInr(s.totalCostInr)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div className="divide-y divide-zinc-100 border-t border-zinc-100 pt-2">
          {runs.length === 0 ? (
            <p className="text-sm text-zinc-400 py-4">No eval runs yet. Click "Run v1 vs v2 eval" to start.</p>
          ) : (
            runs.slice(0, 6).map((r) => (
              <div key={r.id} className="py-3 flex items-center justify-between text-sm">
                <div>
                  <span className="font-medium text-zinc-900">{r.name}</span>
                  <span className="text-xs text-zinc-400 font-mono ml-2">{r.id}</span>
                </div>
                <span
                  className={`badge ${
                    r.status === 'completed'
                      ? 'bg-emerald-50 text-emerald-700'
                      : r.status === 'failed'
                      ? 'bg-rose-50 text-rose-700'
                      : 'bg-amber-50 text-amber-700'
                  }`}
                >
                  {r.status}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
