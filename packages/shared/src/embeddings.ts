const EMBED_DIM = 256;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from', 'as',
  'it', 'this', 'that', 'these', 'those', 'and', 'or', 'but', 'if',
  'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might',
  'do', 'does', 'did', 'please', 'hi', 'hello', 'hey', 'sir', 'madam',
  'me', 'my', 'i', 'you', 'your', 'our', 'we', 'tell', 'know', 'about',
]);

// Light synonym folding for common customer-support & general paraphrases
const SYNONYM_MAP: Record<string, string> = {
  refunds: 'refund',
  refunded: 'refund',
  money: 'refund',
  cashback: 'refund',
  reimbursement: 'refund',
  return: 'refund',
  cancel: 'cancel',
  cancelled: 'cancel',
  canceled: 'cancel',
  cancellation: 'cancel',
  delivery: 'deliver',
  delivered: 'deliver',
  delivering: 'deliver',
  delayed: 'late',
  delay: 'late',
  missing: 'missing',
  absent: 'missing',
  omitted: 'missing',
  items: 'item',
  dishes: 'item',
  food: 'order',
  meal: 'order',
  orders: 'order',
  ordered: 'order',
  policy: 'policy',
  policies: 'policy',
  rule: 'policy',
  rules: 'policy',
  hours: 'time',
  hour: 'time',
  minutes: 'time',
  minute: 'time',
  days: 'time',
  day: 'time',
  long: 'time',
  duration: 'time',
  cost: 'price',
  costs: 'price',
  charge: 'price',
  charges: 'price',
  fee: 'price',
  fees: 'price',
  how: 'how',
  when: 'when',
  what: 'what',
  where: 'where',
  why: 'why',
  status: 'status',
  track: 'status',
  tracking: 'status',
  support: 'help',
  agent: 'help',
  human: 'help',
  cold: 'cold',
  stale: 'cold',
  spoiled: 'spoiled',
  damaged: 'damaged',
  spilled: 'damaged',
  wrong: 'wrong',
  incorrect: 'wrong',
  different: 'wrong',
  gst: 'tax',
  invoice: 'receipt',
  bill: 'receipt',
  address: 'address',
  location: 'address',
  payment: 'pay',
  paid: 'pay',
  upi: 'pay',
  card: 'pay',
  wallet: 'wallet',
};

function fnv1aHash(str: string, seed = 0): number {
  let h = 2166136261 ^ seed;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function normalizeToken(raw: string): string {
  let t = raw.toLowerCase().trim();
  if (SYNONYM_MAP[t]) return SYNONYM_MAP[t];
  if (t.length > 5 && t.endsWith('ing')) t = t.slice(0, -3);
  else if (t.length > 4 && t.endsWith('ed')) t = t.slice(0, -2);
  else if (t.length > 4 && t.endsWith('es')) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
  return SYNONYM_MAP[t] ?? t;
}

export function computeLocalEmbedding(text: string): number[] {
  const vec = new Float64Array(EMBED_DIM);
  const cleaned = text.toLowerCase().replace(/[^a-z0-9\u0900-\u097f\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return Array.from(vec);

  const rawTokens = cleaned.split(' ').filter(Boolean);
  const tokens = rawTokens
    .filter((t) => !STOP_WORDS.has(t))
    .map(normalizeToken);

  const effective = tokens.length > 0 ? tokens : rawTokens;

  // 1. Weighted unigrams (strongest semantic signal)
  for (const tok of effective) {
    const idx1 = fnv1aHash(tok, 17) % EMBED_DIM;
    const sign1 = (fnv1aHash(tok, 31) & 1) === 0 ? 1 : -1;
    vec[idx1] += sign1 * 2.2;

    const idx2 = fnv1aHash(tok, 53) % EMBED_DIM;
    const sign2 = (fnv1aHash(tok, 97) & 1) === 0 ? 1 : -1;
    vec[idx2] += sign2 * 1.4;
  }

  // 2. Token bigrams (phrase context)
  for (let i = 0; i < effective.length - 1; i++) {
    const bigram = `${effective[i]}_${effective[i + 1]}`;
    const idx = fnv1aHash(bigram, 131) % EMBED_DIM;
    const sign = (fnv1aHash(bigram, 191) & 1) === 0 ? 1 : -1;
    vec[idx] += sign * 0.9;
  }

  // 3. Character 4-grams (handles typos & morphological variants)
  const joined = effective.join(' ');
  for (let i = 0; i <= joined.length - 4; i++) {
    const gram = joined.slice(i, i + 4);
    const idx = fnv1aHash(gram, 257) % EMBED_DIM;
    const sign = (fnv1aHash(gram, 311) & 1) === 0 ? 1 : -1;
    vec[idx] += sign * 0.25;
  }

  // L2 normalize
  let normSq = 0;
  for (let i = 0; i < EMBED_DIM; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm === 0) return Array.from(vec);
  return Array.from(vec, (v) => v / norm);
}

export async function computeEmbedding(
  text: string,
  options?: { openaiApiKey?: string; openaiBaseUrl?: string }
): Promise<number[]> {
  if (options?.openaiApiKey) {
    try {
      const base = (options.openaiBaseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
      const res = await fetch(`${base}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.openaiApiKey}`,
        },
        body: JSON.stringify({ model: 'text-embedding-3-small', input: text.slice(0, 4000) }),
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
        const emb = data.data?.[0]?.embedding;
        if (Array.isArray(emb) && emb.length > 0) return emb;
      }
    } catch {
      // Fallback to local embedding silently
    }
  }
  return computeLocalEmbedding(text);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Extracts numeric tokens, order IDs (e.g., ORD-101, #4521), INR amounts, and dates.
 * Used as a hard guard so semantic cache NEVER serves a cached response for a different entity!
 * Example: "What is the status of order ORD-101?" MUST NOT hit "What is the status of order ORD-102?"
 */
export function extractEntitySignature(text: string): string[] {
  const entities = new Set<string>();
  const upper = text.toUpperCase();
  // Order / ticket IDs like ORD-101, TKT-99, #1234
  const ids = upper.match(/\b(?:ORD|ORDER|TKT|TICKET|INV|REF|ID)[-#\s]?\d{2,}\b/g) ?? [];
  for (const id of ids) entities.add(id.replace(/\s+/g, ''));
  // Standalone numbers (amounts, counts, order numbers, years, pin codes)
  const nums = text.match(/\d+(?:\.\d+)?/g) ?? [];
  for (const n of nums) entities.add(n);
  // Negation / polar words that invert meaning
  const lower = text.toLowerCase();
  for (const neg of ['not', 'never', 'without', 'except', 'don\'t', 'dont', 'cannot', 'can\'t', 'won\'t', 'no ']) {
    if (new RegExp(`\\b${neg.trim()}\\b`).test(lower)) {
      entities.add(`NEG:${neg.trim()}`);
    }
  }
  return Array.from(entities).sort();
}

export function hasEntityConflict(sigA: string[], sigB: string[]): boolean {
  if (sigA.length === 0 && sigB.length === 0) return false;
  if (sigA.length !== sigB.length) return true;
  for (let i = 0; i < sigA.length; i++) {
    if (sigA[i] !== sigB[i]) return true;
  }
  return false;
}

export function textJaccardSimilarity(a: string, b: string): number {
  const toSet = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 1)
    );
  const setA = toSet(a);
  const setB = toSet(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  let inter = 0;
  for (const item of setA) if (setB.has(item)) inter++;
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : Number((inter / union).toFixed(4));
}
