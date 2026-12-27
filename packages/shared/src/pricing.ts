export interface ModelPricing {
  provider: string;
  model: string;
  inputUsdPer1M: number;
  outputUsdPer1M: number;
  qualityTier: number; // 1 (highest) - 3 (lowest)
  speedTier: number;   // 1 (fastest) - 3 (slowest)
  costTier: number;    // 1 (cheapest) - 3 (most expensive)
  supportsTools: boolean;
  supportsJsonSchema: boolean;
}

export const MODEL_CATALOG: ModelPricing[] = [
  // OpenAI
  {
    provider: 'openai',
    model: 'gpt-4o-mini',
    inputUsdPer1M: 0.15,
    outputUsdPer1M: 0.60,
    qualityTier: 2,
    speedTier: 1,
    costTier: 1,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  {
    provider: 'openai',
    model: 'gpt-4o',
    inputUsdPer1M: 2.50,
    outputUsdPer1M: 10.00,
    qualityTier: 1,
    speedTier: 2,
    costTier: 3,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  // Anthropic
  {
    provider: 'anthropic',
    model: 'claude-3-5-haiku-latest',
    inputUsdPer1M: 0.80,
    outputUsdPer1M: 4.00,
    qualityTier: 2,
    speedTier: 2,
    costTier: 2,
    supportsTools: true,
    supportsJsonSchema: false,
  },
  {
    provider: 'anthropic',
    model: 'claude-3-5-sonnet-latest',
    inputUsdPer1M: 3.00,
    outputUsdPer1M: 15.00,
    qualityTier: 1,
    speedTier: 2,
    costTier: 3,
    supportsTools: true,
    supportsJsonSchema: false,
  },
  // Google Gemini (free-tier compatible via Google AI Studio)
  {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    inputUsdPer1M: 0.075,
    outputUsdPer1M: 0.30,
    qualityTier: 2,
    speedTier: 1,
    costTier: 1,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  {
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    inputUsdPer1M: 0.10,
    outputUsdPer1M: 0.40,
    qualityTier: 1,
    speedTier: 1,
    costTier: 1,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  {
    provider: 'gemini',
    model: 'gemini-4-hydrogen',
    inputUsdPer1M: 0.25,
    outputUsdPer1M: 1.00,
    qualityTier: 1,
    speedTier: 2,
    costTier: 1,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  {
    provider: 'gemini',
    model: 'gemini-2.0-flash',
    inputUsdPer1M: 0.10,
    outputUsdPer1M: 0.40,
    qualityTier: 2,
    speedTier: 1,
    costTier: 1,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  {
    provider: 'gemini',
    model: 'gemini-2.5-pro',
    inputUsdPer1M: 1.25,
    outputUsdPer1M: 10.00,
    qualityTier: 1,
    speedTier: 2,
    costTier: 2,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  // Groq (free-tier compatible: openai/gpt-oss-* & qwen/qwen3.8-27b)
  {
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    inputUsdPer1M: 0.075,
    outputUsdPer1M: 0.30,
    qualityTier: 2,
    speedTier: 1,
    costTier: 1,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  {
    provider: 'groq',
    model: 'openai/gpt-oss-120b',
    inputUsdPer1M: 0.15,
    outputUsdPer1M: 0.60,
    qualityTier: 1,
    speedTier: 1,
    costTier: 1,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  {
    provider: 'groq',
    model: 'qwen/qwen3.8-27b',
    inputUsdPer1M: 0.12,
    outputUsdPer1M: 0.36,
    qualityTier: 2,
    speedTier: 1,
    costTier: 1,
    supportsTools: true,
    supportsJsonSchema: true,
  },
  {
    provider: 'groq',
    model: 'llama-3.3-70b-versatile',
    inputUsdPer1M: 0.59,
    outputUsdPer1M: 0.79,
    qualityTier: 2,
    speedTier: 1,
    costTier: 1,
    supportsTools: true,
    supportsJsonSchema: true,
  },
];

const DEFAULT_USD_TO_INR = 84.5;

export function findModelPricing(model: string, provider?: string): ModelPricing | undefined {
  const exact = MODEL_CATALOG.find(
    (m) => m.model === model && (!provider || m.provider === provider)
  );
  if (exact) return exact;
  return MODEL_CATALOG.find((m) => m.model === model);
}

export function isKnownModel(model: string): boolean {
  return MODEL_CATALOG.some((m) => m.model === model);
}

export function calculateCostInr(
  provider: string,
  model: string,
  promptTokens: number,
  completionTokens: number,
  usdToInr = DEFAULT_USD_TO_INR
): number {
  const pricing = findModelPricing(model, provider) ?? {
    inputUsdPer1M: 0.50,
    outputUsdPer1M: 1.50,
  };
  const inputUsd = (promptTokens / 1_000_000) * pricing.inputUsdPer1M;
  const outputUsd = (completionTokens / 1_000_000) * pricing.outputUsdPer1M;
  return Number(((inputUsd + outputUsd) * usdToInr).toFixed(6));
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}
