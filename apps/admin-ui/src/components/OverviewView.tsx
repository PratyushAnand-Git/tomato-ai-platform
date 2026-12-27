import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatInr, type OverviewPayload } from '../api.ts';

export function OverviewView({ data }: { data: OverviewPayload }) {
  const { analytics, providerHealth, cacheStats, queueStats, teamCount } = data;

  const primaryKpis = [
    {
      label: 'Requests (24h)',
      value: analytics.totalRequests.toLocaleString(),
      detail: `${teamCount} teams active`,
    },
    {
      label: 'Total Spend',
      value: formatInr(analytics.totalCostInr),
      detail: `${(analytics.totalTokens / 1000).toFixed(1)}k tokens`,
    },
    {
      label: 'Latency p50 / p95',
      value: `${analytics.p50LatencyMs} / ${analytics.p95LatencyMs} ms`,
      detail: `Gateway overhead p95: ${analytics.p95OverheadMs} ms`,
    },
    {
      label: 'Cache Hit Rate',
      value: `${analytics.cacheHitRate}%`,
      detail: `${cacheStats.entries} cached · ${cacheStats.totalHits} hits`,
    },
  ];

  const secondaryStats = [
    { label: 'Error rate', value: `${analytics.errorRate}%`, tone: analytics.errorRate > 5 ? 'text-rose-600' : 'text-zinc-900' },
    { label: 'Fallbacks', value: `${analytics.fallbackCount}`, tone: 'text-zinc-900' },
    { label: 'PII redacted', value: analytics.piiRedactedTotal.toLocaleString(), tone: 'text-zinc-900' },
    { label: 'Traces processed', value: queueStats.done.toLocaleString(), tone: 'text-zinc-900' },
  ];

  return (
    <div className="space-y-8">
      {/* Primary KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
        {primaryKpis.map((kpi) => (
          <div key={kpi.label} className="card">
            <p className="text-xs font-medium text-zinc-500">{kpi.label}</p>
            <p className="text-[28px] font-semibold tracking-tight text-zinc-900 mt-2 tabular-nums leading-none">
              {kpi.value}
            </p>
            <p className="text-xs text-zinc-400 mt-2.5">{kpi.detail}</p>
          </div>
        ))}
      </div>

      {/* Subtle Secondary Metrics Row */}
      <div className="bg-white border border-zinc-200/80 rounded-2xl px-6 py-4 grid grid-cols-2 sm:grid-cols-4 gap-6 divide-y sm:divide-y-0 sm:divide-x divide-zinc-100">
        {secondaryStats.map((s, i) => (
          <div key={s.label} className={i > 0 ? 'sm:pl-6 pt-3 sm:pt-0' : ''}>
            <span className="text-xs text-zinc-500">{s.label}</span>
            <p className={`text-lg font-semibold mt-0.5 tabular-nums ${s.tone}`}>{s.value}</p>
          </div>
        ))}
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div className="card">
          <div className="mb-6">
            <h3 className="text-sm font-semibold text-zinc-900">Spend by team</h3>
            <p className="text-xs text-zinc-400 mt-0.5">Total cost in INR across active product teams</p>
          </div>
          <div className="h-72">
            {analytics.spendByTeam.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-zinc-400">
                No spend recorded yet. Send a request from Playground.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={analytics.spendByTeam.slice(0, 8)} margin={{ top: 4, right: 8, left: -12, bottom: 20 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                  <XAxis
                    dataKey="teamName"
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: '#71717a', fontSize: 11 }}
                    angle={-15}
                    textAnchor="end"
                    interval={0}
                  />
                  <YAxis
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: '#71717a', fontSize: 11 }}
                    tickFormatter={(v) => `₹${v}`}
                  />
                  <Tooltip
                    cursor={{ fill: '#f8fafc' }}
                    contentStyle={{
                      backgroundColor: '#ffffff',
                      border: '1px solid #e4e4e7',
                      borderRadius: 12,
                      boxShadow: '0 4px 16px rgba(0,0,0,0.06)',
                      fontSize: 12,
                    }}
                    formatter={(value: number) => [formatInr(value), 'Spend']}
                  />
                  <Bar dataKey="costInr" fill="#e11d48" radius={[8, 8, 0, 0]} maxBarSize={44} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className="card">
          <div className="mb-6 flex items-start justify-between">
            <div>
              <h3 className="text-sm font-semibold text-zinc-900">Traffic & cache hits</h3>
              <p className="text-xs text-zinc-400 mt-0.5">Hourly volume from the async trace pipeline</p>
            </div>
            <div className="flex items-center gap-4 text-[11px] text-zinc-500">
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-zinc-900" /> Requests
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-500" /> Cache hits
              </span>
            </div>
          </div>
          <div className="h-72">
            {analytics.timeseries.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-zinc-400">
                Waiting for trace stream data…
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={analytics.timeseries.map((d) => ({ ...d, label: d.bucket.slice(11, 16) }))}
                  margin={{ top: 4, right: 8, left: -16, bottom: 0 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                  <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: '#71717a', fontSize: 11 }} />
                  <YAxis axisLine={false} tickLine={false} tick={{ fill: '#71717a', fontSize: 11 }} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#ffffff',
                      border: '1px solid #e4e4e7',
                      borderRadius: 12,
                      boxShadow: '0 4px 16px rgba(0,0,0,0.06)',
                      fontSize: 12,
                    }}
                  />
                  <Area type="monotone" dataKey="requests" stroke="#18181b" strokeWidth={2} fill="#18181b" fillOpacity={0.05} name="Requests" />
                  <Area type="monotone" dataKey="cacheHits" stroke="#10b981" strokeWidth={2} fill="#10b981" fillOpacity={0.08} name="Cache hits" />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </div>

      {/* Provider Health & Performance */}
      <div className="grid grid-cols-1 xl:grid-cols-5 gap-6">
        <div className="card xl:col-span-2">
          <h3 className="text-sm font-semibold text-zinc-900 mb-4">Circuit breakers</h3>
          <div className="divide-y divide-zinc-100">
            {providerHealth.length === 0 ? (
              <p className="text-sm text-zinc-400 py-4">No providers registered yet.</p>
            ) : (
              providerHealth.map((p) => (
                <div key={p.provider} className="py-3 flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        p.state === 'CLOSED' ? 'bg-emerald-500' : p.state === 'HALF_OPEN' ? 'bg-amber-500' : 'bg-rose-500'
                      }`}
                    />
                    <div>
                      <p className="text-sm font-medium capitalize text-zinc-900">{p.provider}</p>
                      <p className="text-xs text-zinc-400">
                        {p.totalRequests} requests · {p.totalFailures} failures
                      </p>
                    </div>
                  </div>
                  <span
                    className={`badge ${
                      p.state === 'CLOSED'
                        ? 'bg-emerald-50 text-emerald-700'
                        : p.state === 'HALF_OPEN'
                        ? 'bg-amber-50 text-amber-700'
                        : 'bg-rose-50 text-rose-700'
                    }`}
                  >
                    {p.state}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="card xl:col-span-3">
          <h3 className="text-sm font-semibold text-zinc-900 mb-4">Provider breakdown</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs font-medium text-zinc-400 border-b border-zinc-100">
                  <th className="pb-3">Provider</th>
                  <th className="pb-3">Requests</th>
                  <th className="pb-3">Avg latency</th>
                  <th className="pb-3">p95 latency</th>
                  <th className="pb-3 text-right">Spend</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {analytics.byProvider.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-zinc-400 text-sm">
                      No provider data yet.
                    </td>
                  </tr>
                ) : (
                  analytics.byProvider.map((p) => (
                    <tr key={p.provider}>
                      <td className="py-3 font-medium capitalize text-zinc-900">{p.provider}</td>
                      <td className="py-3 text-zinc-600 tabular-nums">{p.requests}</td>
                      <td className="py-3 text-zinc-600 tabular-nums">{p.avgLatencyMs} ms</td>
                      <td className="py-3 text-zinc-600 tabular-nums">{p.p95LatencyMs} ms</td>
                      <td className="py-3 text-right font-medium text-zinc-900 tabular-nums">{formatInr(p.costInr)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
