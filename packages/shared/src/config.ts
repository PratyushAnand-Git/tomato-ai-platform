import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs';

// Load .env from repo root if present
const candidates = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), '../../.env'),
  path.resolve(process.cwd(), '../.env'),
];
for (const envPath of candidates) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
    break;
  }
}

export interface TomatoConfig {
  gatewayPort: number;
  controlPlanePort: number;
  mockProvidersPort: number;
  gatewayUrl: string;
  enableEvalHooks: boolean;
  adminApiKey: string;
  dbBackend: 'sqlite' | 'postgres';
  sqlitePath: string;
  databaseUrl: string;
  queueBackend: 'local' | 'redis';
  redisUrl: string;
  semanticCacheEnabled: boolean;
  semanticCacheThreshold: number;
  semanticCacheTtlSeconds: number;
  circuitBreakerFailureThreshold: number;
  circuitBreakerCooldownMs: number;
  circuitBreakerHalfOpenSuccessThreshold: number;
  providerTimeoutMs: number;
  providerMaxRetries: number;
  enableMockProviders: boolean;
  mockProvidersUrl: string;
  mockProviderLatencyMs: number;
  usdToInr: number;
  logLevel: string;
  openaiApiKey: string;
  openaiBaseUrl: string;
  anthropicApiKey: string;
  anthropicBaseUrl: string;
  geminiApiKey: string;
  geminiBaseUrl: string;
  geminiModel: string;
  geminiFastModel: string;
  groqApiKey: string;
  groqBaseUrl: string;
  groqModel: string;
  groqFastModel: string;
}

function findRepoRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

function resolveDefaultSqlitePath(): string {
  const repoRoot = findRepoRoot();
  if (process.env.SQLITE_PATH) {
    // Always resolve relative paths against the monorepo root so every service shares the same DB
    return path.isAbsolute(process.env.SQLITE_PATH)
      ? process.env.SQLITE_PATH
      : path.resolve(repoRoot, process.env.SQLITE_PATH);
  }
  return path.join(repoRoot, 'data', 'tomato.db');
}

export function loadConfig(): TomatoConfig {
  return {
    gatewayPort: Number(process.env.GATEWAY_PORT ?? 3000),
    controlPlanePort: Number(process.env.CONTROL_PLANE_PORT ?? 3001),
    mockProvidersPort: Number(process.env.MOCK_PROVIDERS_PORT ?? 4000),
    gatewayUrl: process.env.GATEWAY_URL ?? `http://localhost:${process.env.GATEWAY_PORT ?? 3000}`,
    enableEvalHooks: (process.env.ENABLE_EVAL_HOOKS ?? 'true').toLowerCase() === 'true',
    adminApiKey: process.env.ADMIN_API_KEY ?? 'tomato-admin-dev-key',
    dbBackend: process.env.DB_BACKEND === 'postgres' ? 'postgres' : 'sqlite',
    sqlitePath: resolveDefaultSqlitePath(),
    databaseUrl: process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato',
    queueBackend: process.env.QUEUE_BACKEND === 'redis' ? 'redis' : 'local',
    redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
    semanticCacheEnabled: (process.env.SEMANTIC_CACHE_ENABLED ?? 'true').toLowerCase() === 'true',
    semanticCacheThreshold: Number(process.env.SEMANTIC_CACHE_THRESHOLD ?? 0.92),
    semanticCacheTtlSeconds: Number(process.env.SEMANTIC_CACHE_TTL_SECONDS ?? 3600),
    circuitBreakerFailureThreshold: Number(process.env.CIRCUIT_BREAKER_FAILURE_THRESHOLD ?? 3),
    circuitBreakerCooldownMs: Number(process.env.CIRCUIT_BREAKER_COOLDOWN_MS ?? 15000),
    circuitBreakerHalfOpenSuccessThreshold: Number(process.env.CIRCUIT_BREAKER_HALF_OPEN_SUCCESS_THRESHOLD ?? 2),
    providerTimeoutMs: Number(process.env.PROVIDER_TIMEOUT_MS ?? 15000),
    providerMaxRetries: Number(process.env.PROVIDER_MAX_RETRIES ?? 2),
    enableMockProviders: (process.env.ENABLE_MOCK_PROVIDERS ?? 'true').toLowerCase() === 'true',
    mockProvidersUrl: process.env.MOCK_PROVIDERS_URL ?? `http://localhost:${process.env.MOCK_PROVIDERS_PORT ?? 4000}`,
    mockProviderLatencyMs: Number(process.env.MOCK_PROVIDER_LATENCY_MS ?? 35),
    usdToInr: Number(process.env.USD_TO_INR ?? 84.5),
    logLevel: process.env.LOG_LEVEL ?? 'info',
    openaiApiKey: process.env.OPENAI_API_KEY ?? '',
    openaiBaseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
    anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1',
    geminiApiKey: process.env.GEMINI_API_KEY ?? '',
    geminiBaseUrl: process.env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai',
    geminiModel: process.env.GEMINI_MODEL ?? 'gemini-3.8-flash',
    geminiFastModel: process.env.GEMINI_FAST_MODEL ?? 'gemini-3.5-flash-lite',
    groqApiKey: process.env.GROQ_API_KEY ?? '',
    groqBaseUrl: process.env.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1',
    groqModel: process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
    groqFastModel: process.env.GROQ_FAST_MODEL ?? 'openai/gpt-oss-20b',
  };
}
