import Fastify from 'fastify';
import { estimateTokens, loadConfig, type ChatMessage, type ToolCall, type ToolDefinition } from '@tomato/shared';

const config = loadConfig();
const app = Fastify({ logger: false });

interface FaultConfig {
  status: number;
  delayMs: number;
  count: number; // remaining faults (-1 = forever)
}

const faultMap = new Map<string, FaultConfig>();
// Track one-shot malformed JSON simulation so repair retry always succeeds on the 2nd attempt
const schemaRepairSeen = new Set<string>();

function flattenContent(c: ChatMessage['content']): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .filter((p) => p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text!)
      .join(' ');
  }
  return '';
}

function getProviderLatency(provider: string, model: string): number {
  const base = config.mockProviderLatencyMs;
  if (provider === 'groq') return Math.max(8, Math.round(base * 0.55));
  if (provider === 'gemini') return Math.max(10, Math.round(base * 0.75));
  if (provider === 'openai') return model.includes('mini') ? Math.max(12, Math.round(base * 0.9)) : Math.round(base * 1.6);
  if (provider === 'anthropic') return model.includes('haiku') ? Math.round(base * 1.1) : Math.round(base * 1.8);
  return base;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function buildSmartResponse(opts: {
  provider: string;
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  responseFormat?: { type?: string; json_schema?: { schema?: Record<string, unknown> } };
}): { content: string | null; toolCalls?: ToolCall[] } {
  const { provider, model, messages, tools, responseFormat } = opts;
  const lastMsg = messages[messages.length - 1];
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => flattenContent(m.content))
    .join('\n');
  const allUserText = messages
    .filter((m) => m.role === 'user')
    .map((m) => flattenContent(m.content))
    .join('\n');
  const lastText = flattenContent(lastMsg?.content ?? '');

  // 1. JSON Schema repair test & structured outputs
  if (responseFormat?.type === 'json_schema' && responseFormat.json_schema?.schema) {
    const isRepairRetry = lastText.includes('failed JSON Schema validation');
    const triggerRepair = allUserText.toLowerCase().includes('[test-repair]') && !isRepairRetry;
    if (triggerRepair) {
      return { content: 'Sure! Here is the info: status is approved (not valid JSON yet).' };
    }
    const schema = responseFormat.json_schema.schema as {
      properties?: Record<string, { type?: string; enum?: unknown[] }>;
      required?: string[];
    };
    const obj: Record<string, unknown> = {};
    const props = schema.properties ?? {};
    for (const [k, prop] of Object.entries(props)) {
      if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        obj[k] = prop.enum[0];
      } else if (prop.type === 'number' || prop.type === 'integer') {
        const numMatch = allUserText.match(/\d+/);
        obj[k] = numMatch ? Number(numMatch[0]) : 100;
      } else if (prop.type === 'boolean') {
        obj[k] = true;
      } else if (prop.type === 'array') {
        obj[k] = ['item_1'];
      } else if (k.toLowerCase().includes('order')) {
        const ord = allUserText.match(/ORD[-#]?\d+/i);
        obj[k] = ord ? ord[0].toUpperCase() : 'ORD-1001';
      } else if (k.toLowerCase().includes('reason') || k.toLowerCase().includes('summary') || k.toLowerCase().includes('message')) {
        obj[k] = `Resolved via ${provider}/${model}`;
      } else {
        obj[k] = `${k}_value`;
      }
    }
    if (Object.keys(obj).length === 0) {
      obj.status = 'ok';
      obj.provider = provider;
    }
    return { content: JSON.stringify(obj) };
  }

  // 2. Tool calling loop for the Tomato Refund Agent (and generic tool-call tests)
  if (tools && tools.length > 0) {
    const toolNames = new Set(tools.map((t) => t.function.name));
    const calledTools = new Set<string>();
    const toolOutputs: Record<string, string> = {};
    for (const m of messages) {
      if (m.role === 'assistant' && m.tool_calls) {
        for (const tc of m.tool_calls) calledTools.add(tc.function.name);
      }
      if (m.role === 'tool' && m.name) {
        toolOutputs[m.name] = flattenContent(m.content);
      }
    }

    const orderMatch = allUserText.match(/ORD[-_]?\d+/i);
    const orderId = orderMatch ? orderMatch[0].toUpperCase().replace('_', '-') : 'ORD-1001';

    // Refund agent multi-step deterministic workflow
    if (toolNames.has('lookup_order') && !calledTools.has('lookup_order')) {
      return {
        content: null,
        toolCalls: [
          {
            id: `call_lookup_${Date.now()}`,
            type: 'function',
            function: { name: 'lookup_order', arguments: JSON.stringify({ order_id: orderId }) },
          },
        ],
      };
    }

    if (toolNames.has('check_refund_policy') && calledTools.has('lookup_order') && !calledTools.has('check_refund_policy')) {
      const reason = /cold|late|delay|stale|missing|wrong|spill|damage/i.test(allUserText)
        ? allUserText.match(/cold|late|delay|stale|missing|wrong|spill|damage/i)![0].toLowerCase()
        : 'missing_item';
      return {
        content: null,
        toolCalls: [
          {
            id: `call_policy_${Date.now()}`,
            type: 'function',
            function: { name: 'check_refund_policy', arguments: JSON.stringify({ order_id: orderId, issue: reason }) },
          },
        ],
      };
    }

    if (
      calledTools.has('lookup_order') &&
      calledTools.has('check_refund_policy') &&
      !calledTools.has('issue_refund') &&
      !calledTools.has('escalate_to_human')
    ) {
      let policyData: { eligible?: boolean; recommended_refund_inr?: number; requires_escalation?: boolean } = {};
      try {
        policyData = JSON.parse(toolOutputs['check_refund_policy'] || '{}');
      } catch {
        policyData = {};
      }
      if (policyData.requires_escalation && toolNames.has('escalate_to_human')) {
        return {
          content: null,
          toolCalls: [
            {
              id: `call_esc_${Date.now()}`,
              type: 'function',
              function: {
                name: 'escalate_to_human',
                arguments: JSON.stringify({ order_id: orderId, reason: 'Amount exceeds auto-refund threshold or repeated claim' }),
              },
            },
          ],
        };
      }
      if (policyData.eligible !== false && toolNames.has('issue_refund')) {
        return {
          content: null,
          toolCalls: [
            {
              id: `call_ref_${Date.now()}`,
              type: 'function',
              function: {
                name: 'issue_refund',
                arguments: JSON.stringify({
                  order_id: orderId,
                  amount_inr: policyData.recommended_refund_inr ?? 180,
                  reason: 'Verified delivery issue per Tomato refund policy',
                }),
              },
            },
          ],
        };
      }
    }

    if (calledTools.has('issue_refund') || calledTools.has('escalate_to_human')) {
      const refInfo = toolOutputs['issue_refund'] ?? toolOutputs['escalate_to_human'] ?? '{}';
      return {
        content: `I have completed the resolution for order ${orderId}. Details: ${refInfo}. Thank you for your patience with Tomato!`,
      };
    }

    // Generic single-tool test support (e.g. get_weather)
    if (toolNames.size > 0 && calledTools.size === 0) {
      const firstTool = tools[0];
      const cityMatch = allUserText.match(/in\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
      const args: Record<string, unknown> = {};
      const props = (firstTool.function.parameters as { properties?: Record<string, { type?: string }> } | undefined)?.properties ?? {};
      for (const [k, def] of Object.entries(props)) {
        if (k.toLowerCase().includes('city') || k.toLowerCase().includes('location')) {
          args[k] = cityMatch ? cityMatch[1] : 'Bengaluru';
        } else if (k.toLowerCase().includes('order')) {
          args[k] = orderId;
        } else if (def.type === 'number' || def.type === 'integer') {
          args[k] = 42;
        } else {
          args[k] = 'sample';
        }
      }
      return {
        content: null,
        toolCalls: [
          {
            id: `call_${Date.now()}`,
            type: 'function',
            function: { name: firstTool.function.name, arguments: JSON.stringify(args) },
          },
        ],
      };
    }
  }

  // 3. Prompt evaluation differentiation (v1 concise vs v2 structured JSON / policy-aware)
  if (systemText.includes('TOMATO_POLICY_V2') || allUserText.includes('TOMATO_POLICY_V2')) {
    const isEligible = /missing|cold|spill|damage|late|wrong/i.test(allUserText);
    const amountMatch = allUserText.match(/(?:rs\.?|₹|inr)\s*(\d+)/i);
    const orderMatch = allUserText.match(/ORD[-#]?\d+/i);
    return {
      content: JSON.stringify({
        decision: isEligible ? 'APPROVE_REFUND' : 'DENY_REFUND',
        order_id: orderMatch ? orderMatch[0].toUpperCase() : 'UNKNOWN',
        refund_inr: isEligible ? (amountMatch ? Number(amountMatch[1]) : 250) : 0,
        policy_code: isEligible ? 'DELIVERY_SLA_BREACH' : 'OUTSIDE_POLICY',
        message: isEligible
          ? 'Refund approved within 24-48 hours to your original payment method.'
          : 'This order does not meet automatic refund eligibility criteria.',
      }),
    };
  }
  if (systemText.includes('TOMATO_POLICY_V1') || allUserText.includes('TOMATO_POLICY_V1')) {
    return {
      content: 'Sorry for the trouble! Please contact support for more details about your order.',
    };
  }

  // 4. General helpful response (preserves evidence of PII redaction if redacted tokens are present!)
  const redactedTokens = lastText.match(/\[REDACTED_[A-Z_]+\]/g);
  if (redactedTokens && redactedTokens.length > 0) {
    return {
      content: `Received your message safely with sensitive data masked (${redactedTokens.join(', ')}). Response generated by ${provider}/${model}.`,
    };
  }

  // 5. Refund/policy FAQ questions (great for semantic cache demos!)
  if (/refund.*(?:time|long|hour|day|when|policy)|how.*get.*refund/i.test(lastText)) {
    return {
      content:
        'Tomato instant refunds to Tomato Wallet settle within 15 minutes. UPI and bank card refunds typically reflect within 2 to 5 business days depending on your bank.',
    };
  }
  if (/cancel.*order|cancellation/i.test(lastText)) {
    return {
      content:
        'You can cancel an order free of charge within 60 seconds of placing it. Once the restaurant starts preparing the meal, a cancellation fee up to 100% may apply.',
    };
  }
  if (/ping|health|hello|hi\b/i.test(lastText.trim())) {
    return {
      content: `Hello from Tomato AI Platform! Served via ${provider} (${model}).`,
    };
  }

  return {
    content: `[${provider}/${model}] Handled your request: "${lastText.slice(0, 120)}".`,
  };
}

async function checkFault(provider: string, reply: { code: (s: number) => { send: (b: unknown) => unknown } }): Promise<boolean> {
  const fault = faultMap.get(provider);
  if (!fault) return false;
  if (fault.delayMs > 0) await sleep(fault.delayMs);
  if (fault.count === 0) {
    faultMap.delete(provider);
    return false;
  }
  if (fault.count > 0) fault.count--;
  reply.code(fault.status).send({
    error: {
      message: `Injected fault (${fault.status}) on ${provider}`,
      type: fault.status === 429 ? 'rate_limit_error' : 'server_error',
    },
  });
  return true;
}

async function handleOpenAICompat(
  provider: string,
  req: { body: Record<string, unknown> },
  reply: {
    code: (s: number) => { send: (b: unknown) => unknown };
    raw: {
      writeHead: (code: number, headers: Record<string, string>) => void;
      write: (chunk: string) => void;
      end: () => void;
    };
  }
): Promise<void> {
  if (await checkFault(provider, reply)) return;

  const body = req.body as {
    model?: string;
    messages?: ChatMessage[];
    stream?: boolean;
    tools?: ToolDefinition[];
    response_format?: { type?: string; json_schema?: { schema?: Record<string, unknown> } };
  };
  const model = body.model ?? 'default-model';
  const messages = body.messages ?? [];
  const latencyMs = getProviderLatency(provider, model);
  await sleep(latencyMs);

  const built = buildSmartResponse({
    provider,
    model,
    messages,
    tools: body.tools,
    responseFormat: body.response_format,
  });

  const promptTokens = estimateTokens(messages.map((m) => flattenContent(m.content)).join(' ') + JSON.stringify(body.tools ?? []));
  const completionTokens = estimateTokens((built.content ?? '') + JSON.stringify(built.toolCalls ?? ''));
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
  const id = `chatcmpl_${provider}_${Date.now().toString(36)}`;
  const created = Math.floor(Date.now() / 1000);

  if (!body.stream) {
    reply.code(200).send({
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: built.content,
            ...(built.toolCalls ? { tool_calls: built.toolCalls } : {}),
          },
          finish_reason: built.toolCalls ? 'tool_calls' : 'stop',
        },
      ],
      usage,
    });
    return;
  }

  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });

  if (built.content) {
    const tokens = built.content.match(/\S+\s*/g) ?? [built.content];
    for (const tok of tokens) {
      const chunk = {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { content: tok }, finish_reason: null }],
      };
      reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
      await sleep(4);
    }
  }

  if (built.toolCalls) {
    const chunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta: { tool_calls: built.toolCalls.map((tc, index) => ({ index, ...tc })) },
          finish_reason: 'tool_calls',
        },
      ],
    };
    reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
  } else {
    const finalChunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage,
    };
    reply.raw.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
  }

  reply.raw.write('data: [DONE]\n\n');
  reply.raw.end();
}

// OpenAI-compatible routes
app.post('/openai/v1/chat/completions', async (req, reply) => handleOpenAICompat('openai', req as never, reply as never));
app.post('/gemini/v1beta/openai/chat/completions', async (req, reply) => handleOpenAICompat('gemini', req as never, reply as never));
app.post('/groq/openai/v1/chat/completions', async (req, reply) => handleOpenAICompat('groq', req as never, reply as never));

// Anthropic native Messages API route
app.post('/anthropic/v1/messages', async (req, reply) => {
  if (await checkFault('anthropic', reply)) return;
  const body = req.body as {
    model?: string;
    system?: string;
    messages?: Array<{ role: string; content: unknown }>;
    tools?: Array<{ name: string; description?: string; input_schema?: Record<string, unknown> }>;
  };
  const model = body.model ?? 'claude-3-5-haiku-latest';
  await sleep(getProviderLatency('anthropic', model));

  const messages: ChatMessage[] = [];
  if (body.system) messages.push({ role: 'system', content: body.system });
  for (const m of body.messages ?? []) {
    if (typeof m.content === 'string') {
      messages.push({ role: m.role as ChatMessage['role'], content: m.content });
    } else if (Array.isArray(m.content)) {
      const text = m.content
        .map((b: Record<string, unknown>) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : ''))
        .join(' ');
      messages.push({ role: m.role as ChatMessage['role'], content: text });
    }
  }
  const tools: ToolDefinition[] | undefined = body.tools?.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));

  const built = buildSmartResponse({ provider: 'anthropic', model, messages, tools });
  const contentBlocks: Array<Record<string, unknown>> = [];
  if (built.content) contentBlocks.push({ type: 'text', text: built.content });
  if (built.toolCalls) {
    for (const tc of built.toolCalls) {
      contentBlocks.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function.name,
        input: JSON.parse(tc.function.arguments || '{}'),
      });
    }
  }

  const inputTokens = estimateTokens(messages.map((m) => flattenContent(m.content)).join(' '));
  const outputTokens = estimateTokens(JSON.stringify(contentBlocks));
  reply.code(200).send({
    id: `msg_ant_${Date.now().toString(36)}`,
    type: 'message',
    role: 'assistant',
    model,
    content: contentBlocks,
    stop_reason: built.toolCalls ? 'tool_use' : 'end_turn',
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  });
});

// Fault injection admin API for automated tests
app.post('/_admin/fault', async (req) => {
  const b = req.body as { provider: string; status?: number; delayMs?: number; count?: number; clear?: boolean };
  if (b.clear) {
    faultMap.delete(b.provider);
    return { ok: true, cleared: b.provider };
  }
  faultMap.set(b.provider, { status: b.status ?? 503, delayMs: b.delayMs ?? 0, count: b.count ?? -1 });
  return { ok: true, provider: b.provider, fault: faultMap.get(b.provider) };
});

app.get('/health', async () => ({ status: 'ok', service: 'mock-providers', faults: Array.from(faultMap.entries()) }));

schemaRepairSeen.clear();

const start = async () => {
  await app.listen({ port: config.mockProvidersPort, host: '0.0.0.0' });
  console.log(`[mock-providers] Listening on http://localhost:${config.mockProvidersPort}`);
};

start().catch((err) => {
  console.error('[mock-providers] Failed to start:', err);
  process.exit(1);
});
