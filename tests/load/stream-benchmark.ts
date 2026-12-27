/**
 * G2 Load Test: 50 concurrent SSE streams through the live Tomato Gateway.
 * Measures gateway overhead p50 / p95 / p99 (provider time excluded via X-Tomato-Gateway-Overhead-Ms header).
 */
const GATEWAY_URL = process.env.GATEWAY_URL ?? 'http://127.0.0.1:3000';
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 50);

function pct(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = arr.slice().sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)].toFixed(2));
}

async function runSingleStream(apiKey: string, idx: number): Promise<{ ok: boolean; totalMs: number; overheadMs: number }> {
  const start = performance.now();
  const res = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'auto',
      stream: true,
      messages: [{ role: 'user', content: `Load test stream #${idx}: How fast is Tomato delivery?` }],
    }),
  });
  const overheadMs = Number(res.headers.get('x-tomato-gateway-overhead-ms') ?? 0);
  const body = await res.text();
  const totalMs = Number((performance.now() - start).toFixed(2));
  const ok = res.status === 200 && body.includes('data: [DONE]');
  return { ok, totalMs, overheadMs };
}

async function main() {
  console.log(`🍅 Tomato AI Gateway SSE Load Test (${CONCURRENCY} concurrent streams)`);
  console.log(`Target: ${GATEWAY_URL}`);

  const teamRes = await fetch(`${GATEWAY_URL}/api/eval/team`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'LoadTest Team', rpm: 1000, budget_inr: 5000 }),
  });
  const { api_key } = (await teamRes.json()) as { api_key: string };

  // Warm up 5 requests to eliminate cold JIT/connection overhead
  await Promise.all(Array.from({ length: 5 }, (_, i) => runSingleStream(api_key, -1 - i)));

  const wallStart = performance.now();
  const results = await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => runSingleStream(api_key, i)));
  const wallMs = Number((performance.now() - wallStart).toFixed(2));

  const succeeded = results.filter((r) => r.ok).length;
  const overheads = results.map((r) => r.overheadMs);
  const totals = results.map((r) => r.totalMs);

  console.log('--- Results ---');
  console.log(`Concurrency:            ${CONCURRENCY}`);
  console.log(`Succeeded:              ${succeeded} / ${CONCURRENCY}`);
  console.log(`Total wall time:        ${wallMs} ms`);
  console.log(`Throughput:             ${((CONCURRENCY / wallMs) * 1000).toFixed(1)} streams/sec`);
  console.log(`End-to-end p50/p95/p99: ${pct(totals, 50)} / ${pct(totals, 95)} / ${pct(totals, 99)} ms`);
  console.log(`Gateway overhead p50:   ${pct(overheads, 50)} ms`);
  console.log(`Gateway overhead p95:   ${pct(overheads, 95)} ms (target < 50 ms)`);
  console.log(`Gateway overhead p99:   ${pct(overheads, 99)} ms`);

  if (succeeded !== CONCURRENCY || pct(overheads, 95) >= 50) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
