import { useEffect, useState } from 'react';
import { Bot, Send, Shield, Zap } from 'lucide-react';
import { apiFetch, formatInr } from '../api.ts';

interface MockOrder {
  orderId: string;
  restaurant: string;
  totalInr: number;
}

interface AgentResponse {
  finalResponse: string;
  traceIds: string[];
  totalCostInr: number;
  totalTokens: number;
  totalLatencyMs: number;
  steps: Array<{
    type: 'llm_call' | 'tool_call';
    name: string;
    output: unknown;
    latencyMs?: number;
  }>;
}

export function PlaygroundAgentView({ onAfterRequest }: { onAfterRequest: () => void }) {
  const [apiKey, setApiKey] = useState('');
  const [prompt, setPrompt] = useState('How long does a Tomato refund take to reach my UPI account?');
  const [model, setModel] = useState('auto');
  const [chaosProvider, setChaosProvider] = useState('');
  const [gwResult, setGwResult] = useState<string | null>(null);
  const [gwMeta, setGwMeta] = useState<Record<string, unknown> | null>(null);
  const [gwLoading, setGwLoading] = useState(false);

  const [orders, setOrders] = useState<MockOrder[]>([]);
  const [complaint, setComplaint] = useState(
    'My biryani in order ORD-1001 arrived cold and 35 minutes late. Please call 9876543210 for refund.'
  );
  const [agentChaos, setAgentChaos] = useState('');
  const [agentResult, setAgentResult] = useState<AgentResponse | null>(null);
  const [agentLoading, setAgentLoading] = useState(false);

  useEffect(() => {
    apiFetch<{ orders: MockOrder[] }>('/api/orders').then((r) => setOrders(r.orders)).catch(() => {});
  }, []);

  async function ensurePlaygroundKey(): Promise<string> {
    if (apiKey.trim()) return apiKey.trim();
    const res = await fetch('/api/eval/team', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Playground Demo', rpm: 120, budget_inr: 200 }),
    });
    const data = (await res.json()) as { api_key: string };
    setApiKey(data.api_key);
    return data.api_key;
  }

  async function sendGatewayTest() {
    setGwLoading(true);
    setGwResult(null);
    try {
      const key = await ensurePlaygroundKey();
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      };
      if (chaosProvider) headers['x-tomato-chaos'] = `fail-provider=${chaosProvider}`;
      const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
      });
      const data = await res.json();
      setGwMeta(data.tomato ?? { status: res.status });
      setGwResult(data.choices?.[0]?.message?.content ?? JSON.stringify(data, null, 2));
      onAfterRequest();
    } catch (err) {
      setGwResult(`Error: ${(err as Error).message}`);
    } finally {
      setGwLoading(false);
    }
  }

  async function runAgent() {
    setAgentLoading(true);
    setAgentResult(null);
    try {
      const res = await apiFetch<AgentResponse>('/api/agent/refund', {
        method: 'POST',
        body: JSON.stringify({ complaint, model: 'auto', chaosFailProvider: agentChaos || undefined }),
      });
      setAgentResult(res);
      onAfterRequest();
    } catch (err) {
      setAgentResult({
        finalResponse: `Error: ${(err as Error).message}`,
        traceIds: [],
        totalCostInr: 0,
        totalTokens: 0,
        totalLatencyMs: 0,
        steps: [],
      });
    } finally {
      setAgentLoading(false);
    }
  }

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
      {/* Gateway Playground */}
      <div className="card space-y-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Zap className="w-4 h-4 text-rose-600" />
            <h3 className="text-base font-semibold text-zinc-900">Gateway playground</h3>
          </div>
          <button
            className="text-xs font-medium px-2.5 py-1 rounded-lg bg-zinc-100 hover:bg-zinc-200 text-zinc-700 flex items-center gap-1 transition-colors"
            onClick={() =>
              setPrompt(
                'मेरा नंबर ९८७६५४३२१० है, email test@tomato.in, Aadhaar 2345 6789 0123, PAN ABCDE1234F — help with refund.'
              )
            }
          >
            <Shield className="w-3 h-3" /> Test PII redaction
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-medium text-zinc-500 block mb-1.5">Model</label>
            <select className="input" value={model} onChange={(e) => setModel(e.target.value)}>
              <option value="auto">auto (team policy)</option>
              <option value="gemini-3.5-flash-lite">gemini-3.5-flash-lite</option>
              <option value="gemini-3.8-flash">gemini-3.8-flash</option>
              <option value="openai/gpt-oss-20b">openai/gpt-oss-20b (Groq)</option>
              <option value="openai/gpt-oss-120b">openai/gpt-oss-120b (Groq)</option>
              <option value="qwen/qwen3.8-27b">qwen/qwen3.8-27b (Groq)</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-zinc-500 block mb-1.5">Chaos injection</label>
            <select className="input" value={chaosProvider} onChange={(e) => setChaosProvider(e.target.value)}>
              <option value="">None (healthy)</option>
              <option value="gemini">fail-provider=gemini</option>
              <option value="groq">fail-provider=groq</option>
            </select>
          </div>
        </div>

        <div>
          <label className="text-xs font-medium text-zinc-500 block mb-1.5">Prompt</label>
          <textarea className="input min-h-[100px]" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </div>

        <button className="btn-primary w-full" onClick={sendGatewayTest} disabled={gwLoading}>
          <Send className="w-3.5 h-3.5" /> {gwLoading ? 'Sending…' : 'Send request'}
        </button>

        {gwResult && (
          <div className="space-y-3 border-t border-zinc-100 pt-4">
            {gwMeta && (
              <div className="flex flex-wrap gap-1.5">
                <span className="badge bg-zinc-100 text-zinc-700">{String(gwMeta.provider ?? '-')}</span>
                <span className={`badge ${gwMeta.cache_hit ? 'bg-emerald-50 text-emerald-700' : 'bg-zinc-100 text-zinc-500'}`}>
                  {gwMeta.cache_hit ? 'cache hit' : 'cache miss'}
                </span>
                {Boolean(gwMeta.fallback_used) && <span className="badge bg-amber-50 text-amber-700">fallback used</span>}
                {Number(gwMeta.pii_redacted_count) > 0 && (
                  <span className="badge bg-rose-50 text-rose-700">redacted {String(gwMeta.pii_redacted_count)} PII</span>
                )}
                {typeof gwMeta.latency_ms === 'number' && (
                  <span className="badge bg-zinc-100 text-zinc-700">{gwMeta.latency_ms} ms</span>
                )}
              </div>
            )}
            <div className="text-sm bg-zinc-50 border border-zinc-200/80 rounded-xl p-4 whitespace-pre-wrap text-zinc-800 leading-relaxed">
              {gwResult}
            </div>
          </div>
        )}
      </div>

      {/* Refund Agent */}
      <div className="card space-y-5">
        <div className="flex items-center gap-2">
          <Bot className="w-4 h-4 text-rose-600" />
          <h3 className="text-base font-semibold text-zinc-900">Tomato refund agent</h3>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          {orders.map((o) => (
            <button
              key={o.orderId}
              onClick={() =>
                setComplaint(
                  o.orderId === 'ORD-1003'
                    ? `Order ${o.orderId} arrived 50 minutes late with missing items. Please refund.`
                    : `My food in order ${o.orderId} arrived cold and late, please refund.`
                )
              }
              className="text-left p-3 rounded-xl bg-zinc-50 hover:bg-zinc-100 border border-zinc-200/70 transition-colors"
            >
              <div className="flex justify-between text-xs font-mono text-zinc-900 font-medium">
                <span>{o.orderId}</span>
                <span>₹{o.totalInr}</span>
              </div>
              <p className="text-xs text-zinc-500 truncate mt-0.5">{o.restaurant}</p>
            </button>
          ))}
        </div>

        <div>
          <label className="text-xs font-medium text-zinc-500 block mb-1.5">Customer complaint</label>
          <textarea className="input min-h-[84px]" value={complaint} onChange={(e) => setComplaint(e.target.value)} />
        </div>

        <div className="flex gap-3">
          <select className="input w-48" value={agentChaos} onChange={(e) => setAgentChaos(e.target.value)}>
            <option value="">No chaos</option>
            <option value="gemini">Fail gemini</option>
            <option value="groq">Fail groq</option>
          </select>
          <button className="btn-accent flex-1" onClick={runAgent} disabled={agentLoading}>
            {agentLoading ? 'Resolving…' : 'Run refund agent'}
          </button>
        </div>

        {agentResult && (
          <div className="space-y-3 border-t border-zinc-100 pt-4">
            <div className="flex flex-wrap gap-2">
              <span className="badge bg-zinc-100 text-zinc-700">{agentResult.totalTokens} tokens</span>
              <span className="badge bg-zinc-100 text-zinc-700">{formatInr(agentResult.totalCostInr)}</span>
              <span className="badge bg-zinc-100 text-zinc-700">{agentResult.traceIds.length} traces</span>
            </div>

            <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
              {agentResult.steps.map((s, idx) => (
                <div key={idx} className="text-xs bg-zinc-50 border border-zinc-100 rounded-xl px-3 py-2 flex items-center justify-between gap-2">
                  <span className="font-medium text-zinc-800 truncate">
                    {s.type === 'tool_call' ? `Tool · ${s.name}` : `LLM · ${s.name}`}
                  </span>
                  {s.latencyMs && <span className="text-zinc-400 tabular-nums shrink-0">{s.latencyMs} ms</span>}
                </div>
              ))}
            </div>

            <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-4 text-sm text-emerald-950 whitespace-pre-wrap leading-relaxed">
              {agentResult.finalResponse}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
