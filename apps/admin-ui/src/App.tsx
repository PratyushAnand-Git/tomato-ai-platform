import { useEffect, useState } from 'react';
import {
  Activity,
  Bot,
  FileCode2,
  GitBranch,
  LayoutDashboard,
  RefreshCw,
  Users,
} from 'lucide-react';
import { apiFetch, type OverviewPayload, type TeamRecord } from './api.ts';
import { OverviewView } from './components/OverviewView.tsx';
import { TeamsView } from './components/TeamsView.tsx';
import { RoutingShadowView } from './components/RoutingShadowView.tsx';
import { PromptsEvalsView } from './components/PromptsEvalsView.tsx';
import { TracesView } from './components/TracesView.tsx';
import { PlaygroundAgentView } from './components/PlaygroundAgentView.tsx';

type Tab = 'overview' | 'teams' | 'routing' | 'prompts' | 'traces' | 'playground';

const NAV: Array<{ id: Tab; label: string; desc: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Overview', desc: 'Spend, latency & provider health', icon: LayoutDashboard },
  { id: 'teams', label: 'Teams & Budgets', desc: 'API keys, RPM & INR caps', icon: Users },
  { id: 'routing', label: 'Routing & Shadow', desc: 'Policies, circuit breakers & A/B', icon: GitBranch },
  { id: 'prompts', label: 'Prompts & Evals', desc: 'Versions, benchmarks & promotion', icon: FileCode2 },
  { id: 'traces', label: 'Traces', desc: 'Async redacted request logs', icon: Activity },
  { id: 'playground', label: 'Playground', desc: 'Test gateway & refund agent', icon: Bot },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('overview');
  const [overview, setOverview] = useState<OverviewPayload | null>(null);
  const [teams, setTeams] = useState<TeamRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const [ov, tm] = await Promise.all([
        apiFetch<OverviewPayload>('/api/overview?hours=24'),
        apiFetch<{ teams: TeamRecord[] }>('/api/teams'),
      ]);
      setOverview(ov);
      setTeams(tm.teams);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 4000);
    return () => clearInterval(timer);
  }, []);

  const currentNav = NAV.find((n) => n.id === tab)!;

  return (
    <div className="min-h-screen flex bg-[#f8f9fb] text-zinc-900">
      {/* Minimal Sidebar */}
      <aside className="w-64 shrink-0 border-r border-zinc-200/80 bg-white flex flex-col">
        <div className="px-6 py-6 flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-rose-600 flex items-center justify-center text-white font-bold text-sm shadow-sm">
            T
          </div>
          <div>
            <p className="font-semibold text-[15px] tracking-tight text-zinc-900 leading-none">Tomato AI</p>
            <p className="text-[11px] text-zinc-400 mt-1">LLM Gateway Console</p>
          </div>
        </div>

        <nav className="flex-1 px-3 py-2 space-y-0.5">
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-[13.5px] font-medium transition-all ${
                  active
                    ? 'bg-zinc-100 text-zinc-900'
                    : 'text-zinc-500 hover:text-zinc-900 hover:bg-zinc-50'
                }`}
              >
                <Icon className={`w-4 h-4 ${active ? 'text-rose-600' : 'text-zinc-400'}`} />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="px-5 py-4 border-t border-zinc-100 space-y-2 text-xs">
          <div className="flex items-center justify-between text-zinc-500">
            <span>Gateway</span>
            <span className="font-mono text-zinc-700">:3000</span>
          </div>
          <div className="flex items-center justify-between text-zinc-500">
            <span>Providers</span>
            <span className="text-zinc-700 font-medium">{overview?.providerHealth.length ?? 0} active</span>
          </div>
          <div className="flex items-center justify-between text-zinc-500">
            <span>Trace queue</span>
            <span className="font-mono text-zinc-700">{overview?.queueStats.pending ?? 0} pending</span>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 min-w-0 flex flex-col">
        <header className="px-8 lg:px-12 py-6 border-b border-zinc-200/70 bg-white/80 backdrop-blur-md sticky top-0 z-20 flex items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-zinc-900">{currentNav.label}</h1>
            <p className="text-sm text-zinc-500 mt-0.5">{currentNav.desc}</p>
          </div>
          <div className="flex items-center gap-3">
            {error && (
              <span className="badge bg-rose-50 text-rose-700 border border-rose-200">
                {error}
              </span>
            )}
            <span className="badge bg-emerald-50 text-emerald-700 border border-emerald-200/80 py-1">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" /> Live
            </span>
            <button className="btn-secondary py-1.5 px-3 text-xs" onClick={refresh}>
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
          </div>
        </header>

        <div className="px-8 lg:px-12 py-8 w-full max-w-[1600px]">
          {loading && !overview ? (
            <div className="text-center py-24 text-zinc-400 text-sm">Loading platform metrics…</div>
          ) : (
            <>
              {tab === 'overview' && overview && <OverviewView data={overview} />}
              {tab === 'teams' && <TeamsView teams={teams} onRefresh={refresh} />}
              {tab === 'routing' && overview && <RoutingShadowView overview={overview} />}
              {tab === 'prompts' && <PromptsEvalsView />}
              {tab === 'traces' && <TracesView />}
              {tab === 'playground' && <PlaygroundAgentView onAfterRequest={refresh} />}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
