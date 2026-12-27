import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runRefundAgent } from '../../apps/refund-agent/src/index.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tomato-it-'));
const dbPath = path.join(tmpDir, 'test.db');

const MOCK_PORT = 4400;
const GW_PORT = 4300;
const CP_PORT = 4301;

const GW_URL = `http://127.0.0.1:${GW_PORT}`;
const CP_URL = `http://127.0.0.1:${CP_PORT}`;

const procs: ChildProcess[] = [];

function startService(entry: string, env: Record<string, string>): ChildProcess {
  const child = spawn('npx', ['tsx', entry], {
    env: {
      ...process.env,
      SQLITE_PATH: dbPath,
      MOCK_PROVIDERS_PORT: String(MOCK_PORT),
      MOCK_PROVIDERS_URL: `http://127.0.0.1:${MOCK_PORT}`,
      MOCK_PROVIDER_LATENCY_MS: '10',
      GATEWAY_PORT: String(GW_PORT),
      GATEWAY_URL: GW_URL,
      CONTROL_PLANE_PORT: String(CP_PORT),
      ENABLE_EVAL_HOOKS: 'true',
      ENABLE_MOCK_PROVIDERS: 'true',
      OPENAI_API_KEY: '',
      ANTHROPIC_API_KEY: '',
      GEMINI_API_KEY: '',
      GROQ_API_KEY: '',
      ...env,
    },
    shell: process.platform === 'win32',
    stdio: 'pipe',
  });
  procs.push(child);
  return child;
}

async function waitForHealth(url: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

describe('Tomato AI Platform End-to-End Integration', () => {
  beforeAll(async () => {
    startService('services/mock-providers/src/index.ts', {});
    startService('services/gateway/src/index.ts', {});
    startService('services/control-plane/src/index.ts', {});
    startService('services/trace-worker/src/index.ts', {});
    startService('services/eval-runner/src/index.ts', {});

    await Promise.all([
      waitForHealth(`http://127.0.0.1:${MOCK_PORT}/health`),
      waitForHealth(`${GW_URL}/health`),
      waitForHealth(`${CP_URL}/health`),
    ]);
  }, 25000);

  afterAll(() => {
    for (const p of procs) p.kill('SIGTERM');
    setTimeout(() => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore Windows handle release race
      }
    }, 500);
  });

  it('exposes exact eval hooks: GET /api/eval/providers & POST /api/eval/team', async () => {
    const pRes = await fetch(`${GW_URL}/api/eval/providers`);
    expect(pRes.status).toBe(200);
    const pJson = (await pRes.json()) as { providers: string[] };
    expect(pJson.providers.length).toBeGreaterThanOrEqual(2);
    expect(pJson.providers).toContain('openai');
    expect(pJson.providers).toContain('gemini');

    const tRes = await fetch(`${GW_URL}/api/eval/team`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rpm: 30, budget_inr: 100, blocked_topics: ['crypto'] }),
    });
    expect(tRes.status).toBe(201);
    const tJson = (await tRes.json()) as { api_key: string };
    expect(tJson.api_key).toMatch(/^tm_/);
  });

  it('M1: supports non-streaming, SSE streaming, and tool calls', async () => {
    const { api_key } = (await (
      await fetch(`${GW_URL}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    ).json()) as { api_key: string };

    // Streaming SSE
    const sRes = await fetch(`${GW_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
      body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'Hello Tomato!' }] }),
    });
    expect(sRes.status).toBe(200);
    expect(sRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await sRes.text();
    expect(sseText).toContain('data: [DONE]');

    // Tool calling
    const toolRes = await fetch(`${GW_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
      body: JSON.stringify({
        model: 'auto',
        messages: [{ role: 'user', content: 'What is the weather in Bengaluru?' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            },
          },
        ],
      }),
    });
    expect(toolRes.status).toBe(200);
    const toolJson = (await toolRes.json()) as { choices: Array<{ message: { tool_calls?: Array<{ function: { name: string } }> } }> };
    expect(toolJson.choices[0].message.tool_calls?.[0].function.name).toBe('get_weather');
  });

  it('M2: Chaos header fail-provider=<name> falls back cleanly and succeeds', async () => {
    const { api_key } = (await (
      await fetch(`${GW_URL}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    ).json()) as { api_key: string };

    const res = await fetch(`${GW_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${api_key}`,
        'x-tomato-chaos': 'fail-provider=gemini',
      },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'Test chaos failover!' }] }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { tomato: { provider: string; fallback_used: boolean; fallback_chain: string[] } };
    expect(json.tomato.provider).not.toBe('gemini');
    expect(json.tomato.fallback_used).toBe(true);
    expect(json.tomato.fallback_chain.some((x) => x.includes('gemini'))).toBe(true);
  });

  it('M3: enforces per-key RPM limit and ₹ budget limit with clear 429 errors', async () => {
    const { api_key } = (await (
      await fetch(`${GW_URL}/api/eval/team`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rpm: 2, budget_inr: 50 }),
      })
    ).json()) as { api_key: string };

    const send = () =>
      fetch(`${GW_URL}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}`, 'x-tomato-cache': 'bypass' },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'ping' }] }),
      });

    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    const limited = await send();
    expect(limited.status).toBe(429);
    const err = (await limited.json()) as { error: { type: string } };
    expect(err.error.type).toBe('rate_limit_error');

    // Tight INR budget test
    const bTeam = (await (
      await fetch(`${GW_URL}/api/eval/team`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rpm: 100, budget_inr: 0.0001 }),
      })
    ).json()) as { api_key: string };

    const first = await fetch(`${GW_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bTeam.api_key}`, 'x-tomato-cache': 'bypass' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'Write a short hello message' }] }),
    });
    expect(first.status).toBe(200);
    // Allow setImmediate spend commit
    await new Promise((r) => setTimeout(r, 80));

    const second = await fetch(`${GW_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bTeam.api_key}`, 'x-tomato-cache': 'bypass' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'Second request should be blocked' }] }),
    });
    expect(second.status).toBe(429);
    const bErr = (await second.json()) as { error: { type: string } };
    expect(bErr.error.type).toBe('budget_exceeded_error');
  });

  it('M4: semantic cache hits per team, isolates teams, and rejects entity conflicts', async () => {
    const t1 = (await (
      await fetch(`${GW_URL}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    ).json()) as { api_key: string };
    const t2 = (await (
      await fetch(`${GW_URL}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    ).json()) as { api_key: string };

    const ask = (key: string, content: string) =>
      fetch(`${GW_URL}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content }] }),
      }).then((r) => r.json() as Promise<{ tomato: { cache_hit: boolean } }>);

    const r1 = await ask(t1.api_key, 'How long does a Tomato refund take?');
    expect(r1.tomato.cache_hit).toBe(false);
    await new Promise((r) => setTimeout(r, 80));

    // Same team repeat = HIT
    const r2 = await ask(t1.api_key, 'How long does a Tomato refund take?');
    expect(r2.tomato.cache_hit).toBe(true);

    // Different team = MUST MISS (strict isolation!)
    const r3 = await ask(t2.api_key, 'How long does a Tomato refund take?');
    expect(r3.tomato.cache_hit).toBe(false);

    // Different order ID = MUST MISS (anti-wrong-answer entity guard!)
    await ask(t1.api_key, 'Check refund status for order ORD-101');
    await new Promise((r) => setTimeout(r, 80));
    const rDiffOrder = await ask(t1.api_key, 'Check refund status for order ORD-102');
    expect(rDiffOrder.tomato.cache_hit).toBe(false);
  });

  it('M5: redacts EN+Hindi PII, blocks disallowed topics, and auto-repairs JSON schema', async () => {
    const { api_key } = (await (
      await fetch(`${GW_URL}/api/eval/team`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ blocked_topics: ['crypto'] }),
      })
    ).json()) as { api_key: string };

    // PII redaction (English + Hindi)
    const piiRes = await fetch(`${GW_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}`, 'x-tomato-cache': 'bypass' },
      body: JSON.stringify({
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: 'Call 9876543210, email a@b.com, PAN ABCDE1234F, आधार २३४५ ६७८९ ०१२३',
          },
        ],
      }),
    });
    expect(piiRes.status).toBe(200);
    const piiJson = (await piiRes.json()) as { choices: Array<{ message: { content: string } }>; tomato: { pii_redacted_count: number } };
    expect(piiJson.tomato.pii_redacted_count).toBe(4);
    expect(piiJson.choices[0].message.content).toContain('[REDACTED_PHONE]');
    expect(piiJson.choices[0].message.content).not.toContain('9876543210');

    // Blocked topic
    const blkRes = await fetch(`${GW_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'Should I buy crypto today?' }] }),
    });
    expect(blkRes.status).toBe(400);

    // JSON schema automatic 1-shot repair retry
    const schRes = await fetch(`${GW_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${api_key}` },
      body: JSON.stringify({
        model: 'auto',
        messages: [{ role: 'user', content: '[test-repair] Evaluate refund for ORD-1001' }],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'refund_decision',
            schema: {
              type: 'object',
              required: ['decision', 'order_id'],
              properties: {
                decision: { type: 'string', enum: ['APPROVE', 'DENY'] },
                order_id: { type: 'string' },
              },
            },
          },
        },
      }),
    });
    expect(schRes.status).toBe(200);
    const schJson = (await schRes.json()) as { choices: Array<{ message: { content: string } }>; tomato: { schema_repaired: boolean } };
    expect(schJson.tomato.schema_repaired).toBe(true);
    const parsed = JSON.parse(schJson.choices[0].message.content) as { decision: string; order_id: string };
    expect(parsed.decision).toBe('APPROVE');
    expect(parsed.order_id).toBe('ORD-1001');
  });

  it('M6 & M7: prompt versioning, eval run, promotion, and async trace pipeline', async () => {
    await fetch(`${CP_URL}/api/prompts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: 'test-refund',
        name: 'Test Refund',
        systemTemplate: 'TOMATO_POLICY_V1: legacy',
        userTemplate: '{{complaint}} {{order_id}}',
      }),
    });
    await fetch(`${CP_URL}/api/prompts/test-refund/versions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        systemTemplate: 'TOMATO_POLICY_V2: structured json',
        userTemplate: '{{complaint}} {{order_id}}',
      }),
    });

    const dsRes = await fetch(`${CP_URL}/api/evals/datasets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'IT Dataset',
        items: [
          {
            label: 'cold',
            inputVars: { complaint: 'Food was cold', order_id: 'ORD-55' },
            expectedContains: ['APPROVE_REFUND'],
            expectedJsonKeys: ['decision', 'order_id'],
          },
        ],
      }),
    });
    const { dataset } = (await dsRes.json()) as { dataset: { id: string } };

    const runRes = await fetch(`${CP_URL}/api/evals/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'v1 vs v2 test',
        datasetId: dataset.id,
        variants: [
          { promptSlug: 'test-refund', promptVersion: 1, model: 'gemini-2.0-flash' },
          { promptSlug: 'test-refund', promptVersion: 2, model: 'gpt-4o-mini' },
        ],
      }),
    });
    const { run } = (await runRes.json()) as { run: { id: string } };

    // Poll until eval-runner completes
    let completed = false;
    for (let i = 0; i < 30; i++) {
      const check = (await (await fetch(`${CP_URL}/api/evals/runs/${run.id}`)).json()) as {
        run: { status: string; summary: Array<{ promptVersion: number; accuracy: number }> };
      };
      if (check.run.status === 'completed') {
        expect(check.run.summary.find((s) => s.promptVersion === 1)?.accuracy).toBe(0);
        expect(check.run.summary.find((s) => s.promptVersion === 2)?.accuracy).toBe(100);
        completed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(completed).toBe(true);

    // Promote v2 without deploy
    const prom = await fetch(`${CP_URL}/api/prompts/test-refund/promote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2 }),
    });
    const promJson = (await prom.json()) as { prompt: { activeVersion: number } };
    expect(promJson.prompt.activeVersion).toBe(2);

    // Verify async traces arrived in control plane
    await new Promise((r) => setTimeout(r, 400));
    const tracesRes = (await (await fetch(`${CP_URL}/api/traces?limit=20`)).json()) as { traces: Array<{ id: string }> };
    expect(tracesRes.traces.length).toBeGreaterThan(5);
  }, 20000);

  it('M8: Refund-Resolution Agent runs end-to-end through the Gateway', async () => {
    const { api_key } = (await (
      await fetch(`${GW_URL}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    ).json()) as { api_key: string };

    const result = await runRefundAgent({
      gatewayUrl: GW_URL,
      apiKey: api_key,
      complaint: 'My biryani in order ORD-1001 arrived cold and 35 minutes late. Please refund me.',
    });
    expect(result.traceIds.length).toBeGreaterThanOrEqual(3);
    expect(result.orderState?.refundIssuedInr).toBeGreaterThan(0);
    expect(result.steps.some((s) => s.name === 'lookup_order')).toBe(true);
    expect(result.steps.some((s) => s.name === 'issue_refund')).toBe(true);
  });
});
