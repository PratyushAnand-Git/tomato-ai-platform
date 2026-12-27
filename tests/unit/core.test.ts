import { describe, expect, it } from 'vitest';
import { calculateCostInr } from '../../packages/shared/src/pricing.js';
import {
  computeLocalEmbedding,
  cosineSimilarity,
  extractEntitySignature,
  hasEntityConflict,
} from '../../packages/shared/src/embeddings.js';
import { CircuitBreakerRegistry } from '../../services/gateway/src/circuit-breaker.js';
import { sortCatalogByStrategy } from '../../services/gateway/src/router.js';

describe('CircuitBreakerRegistry', () => {
  it('transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED', async () => {
    const cb = new CircuitBreakerRegistry({
      failureThreshold: 2,
      cooldownMs: 40,
      halfOpenSuccessThreshold: 2,
    });

    expect(cb.canRequest('openai')).toBe(true);
    cb.recordFailure('openai');
    expect(cb.snapshot('openai').state).toBe('CLOSED');
    cb.recordFailure('openai');
    expect(cb.snapshot('openai').state).toBe('OPEN');
    expect(cb.canRequest('openai')).toBe(false);

    await new Promise((r) => setTimeout(r, 55));
    expect(cb.canRequest('openai')).toBe(true);
    expect(cb.snapshot('openai').state).toBe('HALF_OPEN');

    cb.recordSuccess('openai');
    expect(cb.snapshot('openai').state).toBe('HALF_OPEN');
    cb.recordSuccess('openai');
    expect(cb.snapshot('openai').state).toBe('CLOSED');
  });
});

describe('Semantic cache embeddings & entity guard', () => {
  it('gives high cosine similarity for paraphrased refund policy questions', () => {
    const a = computeLocalEmbedding('How long does a refund take?');
    const b = computeLocalEmbedding('What is the refund time duration?');
    expect(cosineSimilarity(a, b)).toBeGreaterThan(0.5);
  });

  it('blocks cache hits when order IDs or numbers differ (anti-wrong-answer guard)', () => {
    const sig1 = extractEntitySignature('What is the status of order ORD-101?');
    const sig2 = extractEntitySignature('What is the status of order ORD-102?');
    expect(hasEntityConflict(sig1, sig2)).toBe(true);
  });

  it('blocks cache hits on negation flips', () => {
    const sig1 = extractEntitySignature('Is my order eligible for refund?');
    const sig2 = extractEntitySignature('Why is my order not eligible for refund?');
    expect(hasEntityConflict(sig1, sig2)).toBe(true);
  });
});

describe('Routing strategy & INR pricing', () => {
  it('orders cheapest, fastest, and best_quality differently', () => {
    const cheapest = sortCatalogByStrategy('cheapest');
    const best = sortCatalogByStrategy('best_quality');
    expect(['gemini-3.5-flash-lite', 'openai/gpt-oss-20b']).toContain(cheapest[0].model);
    expect(['gemini-3.8-flash', 'openai/gpt-oss-120b', 'gpt-4o', 'claude-3-5-sonnet-latest', 'gemini-2.5-pro']).toContain(best[0].model);
  });

  it('calculates INR cost matching USD->INR rate', () => {
    // gpt-4o-mini: $0.15/1M in, $0.60/1M out @ 84.5 INR/USD
    const cost = calculateCostInr('openai', 'gpt-4o-mini', 1000, 1000, 84.5);
    expect(cost).toBeCloseTo(((0.15 + 0.6) / 1000) * 84.5, 5);
  });
});
