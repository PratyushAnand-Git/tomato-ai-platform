import type { ChatCompletionResponse, ChatMessage, ToolDefinition } from '@tomato/shared';
import { createMockOrdersDb, type MockOrder } from './orders-db.js';

export interface AgentStep {
  step: number;
  type: 'llm_call' | 'tool_call';
  name: string;
  input: unknown;
  output: unknown;
  traceId?: string;
  provider?: string;
  model?: string;
  latencyMs?: number;
  costInr?: number;
}

export interface RefundAgentResult {
  orderId: string | null;
  customerComplaint: string;
  finalResponse: string;
  steps: AgentStep[];
  traceIds: string[];
  totalCostInr: number;
  totalTokens: number;
  totalLatencyMs: number;
  orderState: MockOrder | null;
}

const REFUND_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'lookup_order',
      description: 'Look up a Tomato food delivery order by its order ID (e.g. ORD-1001).',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_refund_policy',
      description: 'Evaluate whether an order qualifies for an automatic refund based on issue type, SLA delay, value, and prior claims.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          issue: { type: 'string', description: 'e.g. cold, late, missing_item, spilled, wrong' },
        },
        required: ['order_id', 'issue'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'issue_refund',
      description: 'Issue a refund in INR to the customer payment method.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          amount_inr: { type: 'number' },
          reason: { type: 'string' },
        },
        required: ['order_id', 'amount_inr', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'escalate_to_human',
      description: 'Escalate a high-value or repeat-claim order to a human support specialist.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['order_id', 'reason'],
      },
    },
  },
];

function executeTool(orders: Map<string, MockOrder>, name: string, args: Record<string, unknown>): unknown {
  const orderId = String(args.order_id ?? '').toUpperCase().replace('_', '-');
  const order = orders.get(orderId);

  if (name === 'lookup_order') {
    if (!order) return { found: false, error: `Order ${orderId} not found` };
    return { found: true, order };
  }

  if (name === 'check_refund_policy') {
    if (!order) return { eligible: false, reason: 'Order not found' };
    const issue = String(args.issue ?? '').toLowerCase();
    const ageHours = (Date.now() - new Date(order.deliveredAt).getTime()) / 3600_000;
    if (ageHours > 48) {
      return {
        eligible: false,
        requires_escalation: false,
        recommended_refund_inr: 0,
        reason: 'Claim submitted past 48-hour post-delivery SLA window',
      };
    }
    if (order.totalInr > 1500 || order.priorRefundClaims >= 2) {
      return {
        eligible: false,
        requires_escalation: true,
        recommended_refund_inr: 0,
        reason: 'High-value order (>₹1500) or >=2 prior claims requires human review',
      };
    }
    let ratio = 0.5;
    if (/missing|wrong|spill|damage/.test(issue)) ratio = 1.0;
    else if (/cold|stale/.test(issue)) ratio = 0.5;
    else if (/late|delay/.test(issue) && order.deliveredMinutesLate >= 25) ratio = 0.35;
    return {
      eligible: true,
      requires_escalation: false,
      recommended_refund_inr: Math.round(order.totalInr * ratio),
      policy_code: 'TOMATO_AUTO_REFUND_V2',
    };
  }

  if (name === 'issue_refund') {
    if (!order) return { ok: false, error: 'Order not found' };
    const amount = Number(args.amount_inr ?? 0);
    order.refundIssuedInr = amount;
    return {
      ok: true,
      refund_id: `RFD-${Date.now().toString(36).toUpperCase()}`,
      order_id: orderId,
      amount_inr: amount,
      method: order.paymentMethod,
      eta: order.paymentMethod === 'TOMATO_WALLET' ? '15 minutes' : '2-5 business days',
    };
  }

  if (name === 'escalate_to_human') {
    if (!order) return { ok: false, error: 'Order not found' };
    order.escalated = true;
    return {
      ok: true,
      ticket_id: `ESC-${Date.now().toString(36).toUpperCase()}`,
      order_id: orderId,
      queue: 'senior-resolution-desk',
      reason: args.reason,
    };
  }

  return { error: `Unknown tool: ${name}` };
}

export async function runRefundAgent(opts: {
  gatewayUrl: string;
  apiKey: string;
  complaint: string;
  model?: string;
  chaosFailProvider?: string;
  maxSteps?: number;
}): Promise<RefundAgentResult> {
  const orders = createMockOrdersDb();
  const startAll = performance.now();
  const maxSteps = opts.maxSteps ?? 6;
  const orderMatch = opts.complaint.match(/ORD[-_]?\d+/i);
  const extractedOrderId = orderMatch ? orderMatch[0].toUpperCase().replace('_', '-') : null;

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content:
        'You are the Tomato Refund-Resolution Agent. Always call lookup_order first, then check_refund_policy, then either issue_refund or escalate_to_human based on policy. Be polite, concise, and quote refund amounts in INR (₹). Never expose customer phone numbers, emails, Aadhaar, or PAN.',
    },
    { role: 'user', content: opts.complaint },
  ];

  const steps: AgentStep[] = [];
  const traceIds: string[] = [];
  let totalCostInr = 0;
  let totalTokens = 0;
  let finalResponse = '';

  for (let step = 1; step <= maxSteps; step++) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${opts.apiKey}`,
    };
    if (opts.chaosFailProvider) {
      headers['x-tomato-chaos'] = `fail-provider=${opts.chaosFailProvider}`;
    }

    const llmStart = performance.now();
    const res = await fetch(`${opts.gatewayUrl.replace(/\/$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: opts.model ?? 'auto',
        messages,
        tools: REFUND_TOOLS,
        tool_choice: 'auto',
        metadata: { app: 'tomato-refund-agent', step, order_id: extractedOrderId },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gateway returned HTTP ${res.status}: ${errText}`);
    }

    const data = (await res.json()) as ChatCompletionResponse;
    const llmLatency = Number((performance.now() - llmStart).toFixed(2));
    const traceId = data.tomato?.trace_id ?? res.headers.get('x-tomato-trace-id') ?? undefined;
    if (traceId) traceIds.push(traceId);
    totalCostInr += data.tomato?.cost_inr ?? 0;
    totalTokens += data.usage?.total_tokens ?? 0;

    const assistantMsg = data.choices[0].message;
    steps.push({
      step,
      type: 'llm_call',
      name: `${data.tomato?.provider ?? 'provider'}/${data.model}`,
      input: { messageCount: messages.length },
      output: assistantMsg.tool_calls ? { toolCalls: assistantMsg.tool_calls.map((t) => t.function.name) } : assistantMsg.content,
      traceId,
      provider: data.tomato?.provider,
      model: data.model,
      latencyMs: llmLatency,
      costInr: data.tomato?.cost_inr ?? 0,
    });

    messages.push({
      role: 'assistant',
      content: assistantMsg.content,
      ...(assistantMsg.tool_calls ? { tool_calls: assistantMsg.tool_calls } : {}),
    });

    if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
      finalResponse = assistantMsg.content ?? 'Done.';
      break;
    }

    for (const tc of assistantMsg.tool_calls) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(tc.function.arguments || '{}');
      } catch {
        parsedArgs = {};
      }
      const toolOut = executeTool(orders, tc.function.name, parsedArgs);
      steps.push({
        step,
        type: 'tool_call',
        name: tc.function.name,
        input: parsedArgs,
        output: toolOut,
      });
      messages.push({
        role: 'tool',
        name: tc.function.name,
        tool_call_id: tc.id,
        content: JSON.stringify(toolOut),
      });
    }
  }

  return {
    orderId: extractedOrderId,
    customerComplaint: opts.complaint,
    finalResponse: finalResponse || 'Max steps reached without final response.',
    steps,
    traceIds,
    totalCostInr: Number(totalCostInr.toFixed(6)),
    totalTokens,
    totalLatencyMs: Number((performance.now() - startAll).toFixed(2)),
    orderState: extractedOrderId ? orders.get(extractedOrderId) ?? null : null,
  };
}

export { createMockOrdersDb, REFUND_TOOLS };
