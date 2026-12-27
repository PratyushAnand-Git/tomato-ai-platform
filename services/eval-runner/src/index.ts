import {
  TomatoDatabase,
  generateApiKey,
  loadConfig,
  renderTemplate,
  type ChatCompletionResponse,
  type EvalDatasetItem,
  type EvalRun,
  type EvalVariantSummary,
} from '@tomato/shared';

const config = loadConfig();
const db = new TomatoDatabase(config.sqlitePath);

let running = true;

function ensureEvalApiKey(): string {
  const slug = 'eval-runner';
  let team = db.getTeamBySlug(slug);
  if (!team) {
    team = db.createTeam({
      name: 'Eval Runner',
      slug,
      rpmLimit: 500,
      budgetInr: 10000,
      budgetTokens: 50_000_000,
      cacheEnabled: false, // Eval runs should always measure live model outputs
    });
  }
  const { rawKey, keyPrefix, keyHash } = generateApiKey(slug);
  db.createApiKey({
    teamId: team.id,
    name: `eval-runner-${Date.now().toString(36)}`,
    keyPrefix,
    keyHash,
    rpmLimit: 500,
  });
  return rawKey;
}

function scoreOutput(output: string, item: EvalDatasetItem): { passed: boolean; score: number; reason: string } {
  const checks: Array<{ ok: boolean; msg: string }> = [];
  const lower = output.toLowerCase();

  for (const substr of item.expectedContains) {
    const ok = lower.includes(substr.toLowerCase());
    checks.push({ ok, msg: ok ? `contains "${substr}"` : `missing "${substr}"` });
  }

  if (item.expectedRegex) {
    const re = new RegExp(item.expectedRegex, 'i');
    const ok = re.test(output);
    checks.push({ ok, msg: ok ? `matches /${item.expectedRegex}/` : `failed regex /${item.expectedRegex}/` });
  }

  if (item.expectedJsonKeys && item.expectedJsonKeys.length > 0) {
    try {
      const cleaned = output.replace(/```(?:json)?|```/gi, '').trim();
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      for (const k of item.expectedJsonKeys) {
        const ok = parsed !== null && typeof parsed === 'object' && k in parsed;
        checks.push({ ok, msg: ok ? `has key "${k}"` : `missing JSON key "${k}"` });
      }
    } catch {
      checks.push({ ok: false, msg: 'output is not valid JSON' });
    }
  }

  if (checks.length === 0) {
    return { passed: output.trim().length > 0, score: output.trim().length > 0 ? 1 : 0, reason: 'non-empty output' };
  }
  const passedCount = checks.filter((c) => c.ok).length;
  const score = Number((passedCount / checks.length).toFixed(3));
  return {
    passed: passedCount === checks.length,
    score,
    reason: checks.map((c) => c.msg).join('; '),
  };
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Number(sorted[idx].toFixed(2));
}

async function executeEvalRun(run: EvalRun): Promise<void> {
  console.log(`[eval-runner] Starting run ${run.id} ("${run.name}")`);
  const dataset = db.getEvalDataset(run.datasetId);
  if (!dataset || dataset.items.length === 0) {
    db.failEvalRun(run.id, 'Eval dataset not found or empty');
    return;
  }

  const evalKey = ensureEvalApiKey();
  const summaries: EvalVariantSummary[] = [];

  for (const variant of run.variants) {
    const resolved = db.resolvePrompt(variant.promptSlug, variant.promptVersion);
    if (!resolved) {
      db.failEvalRun(run.id, `Prompt ${variant.promptSlug}@v${variant.promptVersion} not found`);
      return;
    }

    const variantKey = `${variant.promptSlug}@v${variant.promptVersion} · ${variant.model}`;
    const latencies: number[] = [];
    let passedItems = 0;
    let totalCostInr = 0;
    let totalTokens = 0;

    for (const item of dataset.items) {
      const systemContent = renderTemplate(resolved.version.systemTemplate, item.inputVars);
      const userContent = renderTemplate(resolved.version.userTemplate, item.inputVars);

      const start = performance.now();
      const res = await fetch(`${config.gatewayUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${evalKey}`,
          'x-tomato-cache': 'bypass',
        },
        body: JSON.stringify({
          model: variant.model,
          messages: [
            { role: 'system', content: systemContent },
            { role: 'user', content: userContent },
          ],
          temperature: 0,
          metadata: {
            eval_run_id: run.id,
            prompt_slug: variant.promptSlug,
            prompt_version: variant.promptVersion,
            item_label: item.label,
          },
        }),
      });
      const latencyMs = Number((performance.now() - start).toFixed(2));
      latencies.push(latencyMs);

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        db.insertEvalResult({
          runId: run.id,
          itemId: item.id,
          variantKey,
          promptSlug: variant.promptSlug,
          promptVersion: variant.promptVersion,
          model: variant.model,
          provider: variant.provider ?? 'error',
          renderedPrompt: userContent,
          output: `ERROR ${res.status}: ${errText}`,
          passed: false,
          score: 0,
          reason: `Gateway returned HTTP ${res.status}`,
          latencyMs,
          tokens: 0,
          costInr: 0,
        });
        continue;
      }

      const data = (await res.json()) as ChatCompletionResponse;
      const output = data.choices?.[0]?.message?.content ?? '';
      const tokens = data.usage?.total_tokens ?? 0;
      const costInr = data.tomato?.cost_inr ?? 0;
      const provider = data.tomato?.provider ?? variant.provider ?? 'unknown';
      const scored = scoreOutput(output, item);

      if (scored.passed) passedItems++;
      totalCostInr += costInr;
      totalTokens += tokens;

      db.insertEvalResult({
        runId: run.id,
        itemId: item.id,
        variantKey,
        promptSlug: variant.promptSlug,
        promptVersion: variant.promptVersion,
        model: variant.model,
        provider,
        renderedPrompt: userContent,
        output,
        passed: scored.passed,
        score: scored.score,
        reason: scored.reason,
        latencyMs,
        tokens,
        costInr,
      });
    }

    const totalItems = dataset.items.length;
    summaries.push({
      variantKey,
      promptSlug: variant.promptSlug,
      promptVersion: variant.promptVersion,
      model: variant.model,
      totalItems,
      passedItems,
      accuracy: totalItems ? Number(((passedItems / totalItems) * 100).toFixed(1)) : 0,
      avgLatencyMs: latencies.length ? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2)) : 0,
      p95LatencyMs: p95(latencies),
      totalCostInr: Number(totalCostInr.toFixed(6)),
      avgCostInr: totalItems ? Number((totalCostInr / totalItems).toFixed(6)) : 0,
      avgTokens: totalItems ? Math.round(totalTokens / totalItems) : 0,
    });
  }

  db.completeEvalRun(run.id, summaries);
  console.log(`[eval-runner] Completed run ${run.id}`);
}

async function loop(): Promise<void> {
  console.log(`[eval-runner] Polling for queued eval runs (gateway: ${config.gatewayUrl})`);
  while (running) {
    try {
      const next = db.claimNextQueuedEvalRun();
      if (next) {
        try {
          await executeEvalRun(next);
        } catch (err) {
          db.failEvalRun(next.id, (err as Error).message);
        }
      } else {
        await new Promise((r) => setTimeout(r, 500));
      }
    } catch (err) {
      console.error('[eval-runner] Loop error:', (err as Error).message);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

process.on('SIGINT', () => {
  running = false;
  db.close();
  process.exit(0);
});

loop().catch((err) => {
  console.error('[eval-runner] Fatal error:', err);
  process.exit(1);
});
