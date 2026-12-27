import { useState } from 'react';
import { Copy, Key, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { apiFetch, formatInr, type TeamRecord } from '../api.ts';

export function TeamsView({ teams, onRefresh }: { teams: TeamRecord[]; onRefresh: () => void }) {
  const [name, setName] = useState('');
  const [strategy, setStrategy] = useState<'cheapest' | 'fastest' | 'best_quality'>('cheapest');
  const [rpm, setRpm] = useState(120);
  const [budgetInr, setBudgetInr] = useState(500);
  const [blockedTopics, setBlockedTopics] = useState('crypto, politics');
  const [newKeyBanner, setNewKeyBanner] = useState<{ team: string; key: string } | null>(null);
  const [creating, setCreating] = useState(false);

  async function handleCreateTeam(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    try {
      const res = await apiFetch<{ team: TeamRecord; apiKey: { rawKey: string } }>('/api/teams', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          routingStrategy: strategy,
          rpmLimit: Number(rpm),
          budgetInr: Number(budgetInr),
          blockedTopics: blockedTopics.split(',').map((s) => s.trim()).filter(Boolean),
        }),
      });
      setNewKeyBanner({ team: res.team.name, key: res.apiKey.rawKey });
      setName('');
      onRefresh();
    } finally {
      setCreating(false);
    }
  }

  async function handleIssueKey(teamId: string, teamName: string) {
    const res = await apiFetch<{ rawKey: string }>(`/api/teams/${teamId}/keys`, {
      method: 'POST',
      body: JSON.stringify({ name: `key-${Date.now().toString(36)}` }),
    });
    setNewKeyBanner({ team: teamName, key: res.rawKey });
    onRefresh();
  }

  async function handleRevokeKey(keyId: string) {
    await apiFetch(`/api/keys/${keyId}`, { method: 'DELETE' });
    onRefresh();
  }

  async function handleUpdateStrategy(teamId: string, routingStrategy: TeamRecord['routingStrategy']) {
    await apiFetch(`/api/teams/${teamId}`, { method: 'PATCH', body: JSON.stringify({ routingStrategy }) });
    onRefresh();
  }

  async function handleToggleFlag(teamId: string, patch: Partial<TeamRecord>) {
    await apiFetch(`/api/teams/${teamId}`, { method: 'PATCH', body: JSON.stringify(patch) });
    onRefresh();
  }

  async function handleResetSpend(teamId: string) {
    await apiFetch(`/api/teams/${teamId}/reset-spend`, { method: 'POST' });
    onRefresh();
  }

  return (
    <div className="space-y-6">
      {newKeyBanner && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-emerald-900">
              API key created for {newKeyBanner.team}
            </p>
            <p className="text-xs text-emerald-700 mt-0.5">Copy it now — it will not be shown again.</p>
            <code className="block mt-2 text-xs text-zinc-900 bg-white border border-emerald-200 px-3 py-2 rounded-lg font-mono break-all">
              {newKeyBanner.key}
            </code>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button className="btn-secondary text-xs" onClick={() => navigator.clipboard.writeText(newKeyBanner.key)}>
              <Copy className="w-3.5 h-3.5" /> Copy
            </button>
            <button className="btn-secondary text-xs" onClick={() => setNewKeyBanner(null)}>Dismiss</button>
          </div>
        </div>
      )}

      <form onSubmit={handleCreateTeam} className="card">
        <h3 className="text-sm font-semibold text-zinc-900 mb-4">Create a new team</h3>
        <div className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
          <div className="md:col-span-2">
            <label className="text-xs font-medium text-zinc-500 block mb-1.5">Team name</label>
            <input className="input" placeholder="e.g. Delivery ETA Squad" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <label className="text-xs font-medium text-zinc-500 block mb-1.5">Policy</label>
            <select className="input" value={strategy} onChange={(e) => setStrategy(e.target.value as TeamRecord['routingStrategy'])}>
              <option value="cheapest">Cheapest</option>
              <option value="fastest">Fastest</option>
              <option value="best_quality">Best quality</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-zinc-500 block mb-1.5">RPM / Budget (₹)</label>
            <div className="flex gap-2">
              <input className="input" type="number" value={rpm} onChange={(e) => setRpm(Number(e.target.value))} />
              <input className="input" type="number" value={budgetInr} onChange={(e) => setBudgetInr(Number(e.target.value))} />
            </div>
          </div>
          <div>
            <label className="text-xs font-medium text-zinc-500 block mb-1.5">Blocked topics</label>
            <input className="input" value={blockedTopics} onChange={(e) => setBlockedTopics(e.target.value)} placeholder="comma,separated" />
          </div>
          <button className="btn-primary w-full" type="submit" disabled={creating}>
            <Plus className="w-4 h-4" /> Create team
          </button>
        </div>
      </form>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        {teams.map((t) => {
          const pct = t.budgetInr > 0 ? Math.min(100, (t.spentInr / t.budgetInr) * 100) : 0;
          return (
            <div key={t.id} className="card space-y-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-base font-semibold text-zinc-900">{t.name}</h3>
                    <span className="text-xs text-zinc-400 font-mono">{t.slug}</span>
                  </div>
                  <p className="text-xs text-zinc-500 mt-1">
                    {t.rpmLimit} RPM · {t.spentTokens.toLocaleString()} / {t.budgetTokens.toLocaleString()} tokens
                  </p>
                </div>
                <select
                  className="input w-36 py-1.5 text-xs"
                  value={t.routingStrategy}
                  onChange={(e) => handleUpdateStrategy(t.id, e.target.value as TeamRecord['routingStrategy'])}
                >
                  <option value="cheapest">cheapest</option>
                  <option value="fastest">fastest</option>
                  <option value="best_quality">best_quality</option>
                </select>
              </div>

              <div>
                <div className="flex justify-between text-xs mb-1.5">
                  <span className="text-zinc-500">Monthly budget</span>
                  <span className="font-medium text-zinc-900 tabular-nums">
                    {formatInr(t.spentInr)} / {formatInr(t.budgetInr)}
                  </span>
                </div>
                <div className="h-1.5 bg-zinc-100 rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${pct >= 90 ? 'bg-rose-500' : pct >= 60 ? 'bg-amber-400' : 'bg-zinc-900'}`}
                    style={{ width: `${Math.max(pct, pct > 0 ? 2 : 0)}%` }}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => handleToggleFlag(t.id, { cacheEnabled: !t.cacheEnabled })}
                  className={`badge cursor-pointer border ${t.cacheEnabled ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-zinc-50 text-zinc-500 border-zinc-200'}`}
                >
                  Cache {t.cacheEnabled ? 'on' : 'off'}
                </button>
                <button
                  onClick={() =>
                    handleToggleFlag(t.id, {
                      shadowEnabled: !t.shadowEnabled,
                      shadowProvider: t.shadowProvider ?? 'groq',
                      shadowModel: t.shadowModel ?? 'openai/gpt-oss-20b',
                    })
                  }
                  className={`badge cursor-pointer border ${t.shadowEnabled ? 'bg-sky-50 text-sky-700 border-sky-200' : 'bg-zinc-50 text-zinc-500 border-zinc-200'}`}
                >
                  Shadow {t.shadowEnabled ? 'on' : 'off'}
                </button>
                <button
                  onClick={() =>
                    handleToggleFlag(t.id, {
                      abEnabled: !t.abEnabled,
                      abVariantAModel: t.abVariantAModel ?? 'gemini-3.5-flash-lite',
                      abVariantBModel: t.abVariantBModel ?? 'openai/gpt-oss-20b',
                    })
                  }
                  className={`badge cursor-pointer border ${t.abEnabled ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-zinc-50 text-zinc-500 border-zinc-200'}`}
                >
                  A/B {t.abEnabled ? `${Math.round(t.abSplitRatio * 100)}%` : 'off'}
                </button>
                {t.blockedTopics.map((topic) => (
                  <span key={topic} className="badge bg-rose-50 text-rose-700 border border-rose-200/80">
                    blocks {topic}
                  </span>
                ))}
              </div>

              <div className="border-t border-zinc-100 pt-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-zinc-500">API keys ({t.keys.filter((k) => k.isActive).length} active)</span>
                  <div className="flex gap-3">
                    <button className="text-zinc-500 hover:text-zinc-900 flex items-center gap-1" onClick={() => handleResetSpend(t.id)}>
                      <RotateCcw className="w-3 h-3" /> Reset
                    </button>
                    <button className="text-rose-600 hover:text-rose-700 font-medium flex items-center gap-1" onClick={() => handleIssueKey(t.id, t.name)}>
                      <Key className="w-3 h-3" /> New key
                    </button>
                  </div>
                </div>
                <div className="space-y-1.5">
                  {t.keys.map((k) => (
                    <div key={k.id} className="flex items-center justify-between text-xs bg-zinc-50 border border-zinc-100 px-3 py-2 rounded-xl">
                      <div className="flex items-center gap-2.5">
                        <span className={`w-1.5 h-1.5 rounded-full ${k.isActive ? 'bg-emerald-500' : 'bg-zinc-300'}`} />
                        <span className="font-medium text-zinc-700">{k.name}</span>
                        <code className="text-zinc-400 font-mono">{k.keyPrefix}</code>
                      </div>
                      {k.isActive && (
                        <button className="text-zinc-400 hover:text-rose-600 transition-colors" onClick={() => handleRevokeKey(k.id)} title="Revoke key">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
