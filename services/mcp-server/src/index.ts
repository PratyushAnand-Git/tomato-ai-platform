import readline from 'node:readline';
import { TomatoDatabase, loadConfig } from '@tomato/shared';

/**
 * BONUS: Tomato AI Platform MCP Server (stdio JSON-RPC 2.0, MCP protocol 2024-11-05).
 * Lets AI assistants ask live operational questions like:
 *   - "Which team spent the most yesterday?"
 *   - "What is the current circuit breaker status across providers?"
 *   - "Show recent gateway errors and p95 latency."
 *   - "Compare prompt v1 vs v2 from the latest eval run."
 */

const config = loadConfig();
const db = new TomatoDatabase(config.sqlitePath);

const TOOLS = [
  {
    name: 'top_spending_teams',
    description: 'Returns teams ranked by INR (₹) spend over the given lookback window (default 24h). Answers "which team spent the most yesterday?".',
    inputSchema: {
      type: 'object',
      properties: {
        hours: { type: 'number', description: 'Lookback window in hours (default 24)' },
        limit: { type: 'number', description: 'Max teams to return (default 5)' },
      },
    },
  },
  {
    name: 'get_platform_summary',
    description: 'Returns overall Tomato AI Gateway health: requests, error rate, p50/p95/p99 latency, cache hit rate, fallback rate, PII redactions, and spend.',
    inputSchema: {
      type: 'object',
      properties: { hours: { type: 'number', description: 'Lookback window in hours (default 24)' } },
    },
  },
  {
    name: 'get_team_usage',
    description: 'Returns budget, spend, tokens, RPM limit, blocked topics, and recent traces for a specific team by name or slug.',
    inputSchema: {
      type: 'object',
      properties: { team: { type: 'string', description: 'Team name, slug, or ID' } },
      required: ['team'],
    },
  },
  {
    name: 'get_circuit_breaker_status',
    description: 'Returns live circuit breaker state (CLOSED, OPEN, HALF_OPEN) and failure counts for every LLM provider.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_recent_errors',
    description: 'Lists recent error traces (429 rate limits, budget exceeded, blocked topics, 5xx provider failures).',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Max errors to return (default 10)' } },
    },
  },
  {
    name: 'compare_prompt_versions',
    description: 'Returns the latest eval runs comparing prompt versions and models on accuracy, latency, and ₹ cost.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_cache_stats',
    description: 'Returns semantic cache entries and hit totals broken down by team.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function callTool(name: string, args: Record<string, unknown>): unknown {
  if (name === 'top_spending_teams') {
    const hours = Number(args.hours ?? 24);
    const limit = Number(args.limit ?? 5);
    const analytics = db.getAnalytics(hours);
    const ranked = analytics.spendByTeam.slice(0, limit);
    return {
      window_hours: hours,
      top_team: ranked[0] ?? null,
      teams: ranked,
    };
  }

  if (name === 'get_platform_summary') {
    const hours = Number(args.hours ?? 24);
    return {
      analytics: db.getAnalytics(hours),
      queue: db.getQueueStats(),
      cache: db.getSemanticCacheStats(),
    };
  }

  if (name === 'get_team_usage') {
    const query = String(args.team ?? '').toLowerCase();
    const team = db
      .listTeams()
      .find((t) => t.id === query || t.slug.toLowerCase() === query || t.name.toLowerCase().includes(query));
    if (!team) return { error: `Team "${args.team}" not found` };
    return {
      team,
      budget_utilization_pct: team.budgetInr > 0 ? Number(((team.spentInr / team.budgetInr) * 100).toFixed(2)) : 0,
      recent_traces: db.listTraces({ teamId: team.id, limit: 10 }),
    };
  }

  if (name === 'get_circuit_breaker_status') {
    return { providers: db.listProviderHealth() };
  }

  if (name === 'list_recent_errors') {
    const limit = Number(args.limit ?? 10);
    return { errors: db.listTraces({ status: 'error', limit }) };
  }

  if (name === 'compare_prompt_versions') {
    return { runs: db.listEvalRuns().slice(0, 10) };
  }

  if (name === 'get_cache_stats') {
    return db.getSemanticCacheStats();
  }

  throw new Error(`Unknown tool: ${name}`);
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function sendResponse(id: string | number | null | undefined, result: unknown): void {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id: string | number | null | undefined, code: number, message: string): void {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }

  try {
    if (req.method === 'initialize') {
      sendResponse(req.id, {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'tomato-ai-platform-mcp', version: '1.0.0' },
        capabilities: { tools: {} },
      });
    } else if (req.method === 'notifications/initialized') {
      // No response required
    } else if (req.method === 'tools/list') {
      sendResponse(req.id, { tools: TOOLS });
    } else if (req.method === 'tools/call') {
      const p = req.params as { name: string; arguments?: Record<string, unknown> };
      const out = callTool(p.name, p.arguments ?? {});
      sendResponse(req.id, {
        content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
      });
    } else if (req.method === 'ping') {
      sendResponse(req.id, {});
    } else {
      sendError(req.id, -32601, `Method not found: ${req.method}`);
    }
  } catch (err) {
    sendError(req.id, -32000, (err as Error).message);
  }
});

console.error('[mcp-server] Tomato AI Platform MCP server listening on stdio');
