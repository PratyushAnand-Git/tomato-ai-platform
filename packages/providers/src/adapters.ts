import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  TomatoConfig,
  ToolCall,
} from '@tomato/shared';
import { estimateTokens } from '@tomato/shared';

export class ProviderError extends Error {
  public readonly provider: string;
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly errorType: string;

  constructor(opts: {
    provider: string;
    message: string;
    statusCode: number;
    retryable: boolean;
    errorType?: string;
  }) {
    super(opts.message);
    this.name = 'ProviderError';
    this.provider = opts.provider;
    this.statusCode = opts.statusCode;
    this.retryable = opts.retryable;
    this.errorType = opts.errorType ?? (opts.statusCode === 429 ? 'rate_limit_error' : opts.statusCode === 504 ? 'timeout_error' : 'provider_error');
  }
}

export interface StreamChunkResult {
  sseData: string; // raw OpenAI chunk JSON string (without "data: ")
  textDelta?: string;
  toolCallDelta?: boolean;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export interface ProviderAdapter {
  readonly name: string;
  readonly isMock: boolean;
  readonly defaultModels: string[];
  chat(request: ChatCompletionRequest, model: string, timeoutMs: number): Promise<ChatCompletionResponse>;
  chatStream(
    request: ChatCompletionRequest,
    model: string,
    timeoutMs: number,
    onChunk: (chunk: StreamChunkResult) => void
  ): Promise<{ usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }; text: string; hasToolCalls: boolean }>;
}

function classifyHttpError(provider: string, status: number, bodyText: string): ProviderError {
  const retryable = status === 429 || status === 408 || status === 500 || status === 502 || status === 503 || status === 504;
  return new ProviderError({
    provider,
    statusCode: status,
    retryable,
    message: `${provider} returned HTTP ${status}: ${bodyText.slice(0, 300)}`,
  });
}

function flattenContent(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text!)
      .join('\n');
  }
  return '';
}

function normalizeMessagesPromptTokens(messages: ChatMessage[]): number {
  const totalText = messages.map((m) => `${m.role}:${flattenContent(m.content)}${m.tool_calls ? JSON.stringify(m.tool_calls) : ''}`).join('\n');
  return estimateTokens(totalText);
}

/**
 * Adapter for OpenAI-compatible HTTP endpoints (OpenAI, Gemini OpenAI-compat, Groq, or local mock server).
 */
export class OpenAICompatProvider implements ProviderAdapter {
  public readonly name: string;
  public readonly isMock: boolean;
  public readonly defaultModels: string[];
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(opts: { name: string; baseUrl: string; apiKey: string; isMock: boolean; defaultModels: string[] }) {
    this.name = opts.name;
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.apiKey = opts.apiKey;
    this.isMock = opts.isMock;
    this.defaultModels = opts.defaultModels;
  }

  public async chat(request: ChatCompletionRequest, model: string, timeoutMs: number): Promise<ChatCompletionResponse> {
    const url = `${this.baseUrl}/chat/completions`;
    // Strip Tomato-internal fields (e.g. metadata) rejected by strict OpenAI-compat providers like Gemini
    const { metadata: _metadata, ...upstreamRequest } = request;
    const body = { ...upstreamRequest, model, stream: false };
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey || 'mock-key'}`,
          'x-tomato-provider': this.name,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
      throw new ProviderError({
        provider: this.name,
        statusCode: isTimeout ? 504 : 503,
        retryable: true,
        errorType: isTimeout ? 'timeout_error' : 'network_error',
        message: `${this.name} ${isTimeout ? 'timed out' : 'connection failed'}: ${e.message}`,
      });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw classifyHttpError(this.name, res.status, text);
    }

    const data = (await res.json()) as ChatCompletionResponse;
    // Normalize usage if provider omitted it
    if (!data.usage) {
      const pTok = normalizeMessagesPromptTokens(request.messages);
      const cTok = estimateTokens(data.choices?.[0]?.message?.content ?? '');
      data.usage = { prompt_tokens: pTok, completion_tokens: cTok, total_tokens: pTok + cTok };
    }
    return data;
  }

  public async chatStream(
    request: ChatCompletionRequest,
    model: string,
    timeoutMs: number,
    onChunk: (chunk: StreamChunkResult) => void
  ): Promise<{ usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }; text: string; hasToolCalls: boolean }> {
    const url = `${this.baseUrl}/chat/completions`;
    const { metadata: _metadata, ...upstreamRequest } = request;
    const body: Record<string, unknown> = { ...upstreamRequest, model, stream: true };
    // Ask OpenAI-compatible APIs to emit final usage chunk if supported
    body.stream_options = { include_usage: true };

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey || 'mock-key'}`,
          'x-tomato-provider': this.name,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
      throw new ProviderError({
        provider: this.name,
        statusCode: isTimeout ? 504 : 503,
        retryable: true,
        errorType: isTimeout ? 'timeout_error' : 'network_error',
        message: `${this.name} stream ${isTimeout ? 'timed out' : 'connection failed'}: ${e.message}`,
      });
    }

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw classifyHttpError(this.name, res.status || 502, text || 'Empty stream body');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let collectedText = '';
    let hasToolCalls = false;
    let finalUsage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string; tool_calls?: unknown[] } }>;
            usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
          };
          const delta = parsed.choices?.[0]?.delta;
          const textDelta = delta?.content ?? undefined;
          const toolCallDelta = Boolean(delta?.tool_calls && delta.tool_calls.length > 0);
          if (textDelta) collectedText += textDelta;
          if (toolCallDelta) hasToolCalls = true;
          if (parsed.usage) finalUsage = parsed.usage;
          onChunk({ sseData: payload, textDelta, toolCallDelta, usage: parsed.usage });
        } catch {
          // Forward valid raw JSON only
        }
      }
    }

    const promptTokens = finalUsage?.prompt_tokens ?? normalizeMessagesPromptTokens(request.messages);
    const completionTokens = finalUsage?.completion_tokens ?? estimateTokens(collectedText);
    return {
      usage: finalUsage ?? {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
      text: collectedText,
      hasToolCalls,
    };
  }
}

/**
 * Native Anthropic Messages API adapter translated to/from OpenAI Chat Completions format.
 */
export class AnthropicProvider implements ProviderAdapter {
  public readonly name = 'anthropic';
  public readonly isMock: boolean;
  public readonly defaultModels = ['claude-3-5-haiku-latest', 'claude-3-5-sonnet-latest'];
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(opts: { baseUrl: string; apiKey: string; isMock: boolean }) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.apiKey = opts.apiKey;
    this.isMock = opts.isMock;
  }

  private toAnthropicBody(request: ChatCompletionRequest, model: string, stream: boolean): Record<string, unknown> {
    const systemParts: string[] = [];
    const messages: Array<Record<string, unknown>> = [];

    for (const m of request.messages) {
      if (m.role === 'system') {
        systemParts.push(flattenContent(m.content));
      } else if (m.role === 'tool') {
        messages.push({
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: m.tool_call_id ?? 'call_0', content: flattenContent(m.content) }],
        });
      } else if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        const blocks: Array<Record<string, unknown>> = [];
        const txt = flattenContent(m.content);
        if (txt) blocks.push({ type: 'text', text: txt });
        for (const tc of m.tool_calls) {
          let input: unknown = {};
          try {
            input = JSON.parse(tc.function.arguments || '{}');
          } catch {
            input = {};
          }
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
        }
        messages.push({ role: 'assistant', content: blocks });
      } else {
        messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: flattenContent(m.content) });
      }
    }

    const body: Record<string, unknown> = {
      model,
      max_tokens: request.max_tokens ?? 1024,
      messages,
      stream,
    };
    if (systemParts.length > 0) body.system = systemParts.join('\n\n');
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description ?? '',
        input_schema: t.function.parameters ?? { type: 'object', properties: {} },
      }));
    }
    return body;
  }

  public async chat(request: ChatCompletionRequest, model: string, timeoutMs: number): Promise<ChatCompletionResponse> {
    const url = `${this.baseUrl}/messages`;
    const body = this.toAnthropicBody(request, model, false);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey || 'mock-key',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
      throw new ProviderError({
        provider: this.name,
        statusCode: isTimeout ? 504 : 503,
        retryable: true,
        errorType: isTimeout ? 'timeout_error' : 'network_error',
        message: `anthropic ${isTimeout ? 'timed out' : 'connection failed'}: ${e.message}`,
      });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw classifyHttpError(this.name, res.status, text);
    }

    const data = (await res.json()) as {
      id: string;
      model: string;
      content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
      stop_reason?: string;
      usage?: { input_tokens: number; output_tokens: number };
    };

    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of data.content ?? []) {
      if (block.type === 'text' && block.text) textParts.push(block.text);
      if (block.type === 'tool_use' && block.name) {
        toolCalls.push({
          id: block.id ?? `call_${Date.now()}`,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }

    const promptTokens = data.usage?.input_tokens ?? normalizeMessagesPromptTokens(request.messages);
    const completionTokens = data.usage?.output_tokens ?? estimateTokens(textParts.join(''));

    return {
      id: data.id ?? `chatcmpl_ant_${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: data.model ?? model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  }

  public async chatStream(
    request: ChatCompletionRequest,
    model: string,
    timeoutMs: number,
    onChunk: (chunk: StreamChunkResult) => void
  ): Promise<{ usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }; text: string; hasToolCalls: boolean }> {
    // Call non-streaming or Anthropic SSE; if mock server returns Anthropic SSE, parse it seamlessly
    const completion = await this.chat(request, model, timeoutMs);
    const msg = completion.choices[0].message;
    const id = completion.id;
    const created = completion.created;
    let text = '';

    if (msg.content) {
      const words = msg.content.match(/\S+\s*/g) ?? [msg.content];
      for (const word of words) {
        text += word;
        const chunkObj = {
          id,
          object: 'chat.completion.chunk',
          created,
          model: completion.model,
          choices: [{ index: 0, delta: { content: word }, finish_reason: null }],
        };
        onChunk({ sseData: JSON.stringify(chunkObj), textDelta: word });
      }
    }

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      const chunkObj = {
        id,
        object: 'chat.completion.chunk',
        created,
        model: completion.model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: msg.tool_calls.map((tc, index) => ({ index, ...tc })),
            },
            finish_reason: 'tool_calls',
          },
        ],
      };
      onChunk({ sseData: JSON.stringify(chunkObj), toolCallDelta: true });
    } else {
      const finalChunk = {
        id,
        object: 'chat.completion.chunk',
        created,
        model: completion.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: completion.usage,
      };
      onChunk({ sseData: JSON.stringify(finalChunk), usage: completion.usage });
    }

    return {
      usage: completion.usage,
      text,
      hasToolCalls: Boolean(msg.tool_calls && msg.tool_calls.length > 0),
    };
  }
}

export function buildProviderRegistry(config: TomatoConfig): Map<string, ProviderAdapter> {
  const registry = new Map<string, ProviderAdapter>();
  const mockBase = config.mockProvidersUrl.replace(/\/$/, '');

  // OpenAI
  if (config.openaiApiKey) {
    registry.set(
      'openai',
      new OpenAICompatProvider({
        name: 'openai',
        baseUrl: config.openaiBaseUrl,
        apiKey: config.openaiApiKey,
        isMock: false,
        defaultModels: ['gpt-4o-mini', 'gpt-4o'],
      })
    );
  } else if (config.enableMockProviders) {
    registry.set(
      'openai',
      new OpenAICompatProvider({
        name: 'openai',
        baseUrl: `${mockBase}/openai/v1`,
        apiKey: 'mock-openai',
        isMock: true,
        defaultModels: ['gpt-4o-mini', 'gpt-4o'],
      })
    );
  }

  // Anthropic
  if (config.anthropicApiKey) {
    registry.set(
      'anthropic',
      new AnthropicProvider({
        baseUrl: config.anthropicBaseUrl,
        apiKey: config.anthropicApiKey,
        isMock: false,
      })
    );
  } else if (config.enableMockProviders) {
    registry.set(
      'anthropic',
      new AnthropicProvider({
        baseUrl: `${mockBase}/anthropic/v1`,
        apiKey: 'mock-anthropic',
        isMock: true,
      })
    );
  }

  // Gemini (OpenAI-compatible endpoint — free tier via Google AI Studio)
  if (config.geminiApiKey) {
    registry.set(
      'gemini',
      new OpenAICompatProvider({
        name: 'gemini',
        baseUrl: config.geminiBaseUrl,
        apiKey: config.geminiApiKey,
        isMock: false,
        defaultModels: [config.geminiFastModel, config.geminiModel],
      })
    );
  } else if (config.enableMockProviders) {
    registry.set(
      'gemini',
      new OpenAICompatProvider({
        name: 'gemini',
        baseUrl: `${mockBase}/gemini/v1beta/openai`,
        apiKey: 'mock-gemini',
        isMock: true,
        defaultModels: [config.geminiFastModel, config.geminiModel],
      })
    );
  }

  // Groq (OpenAI-compatible endpoint — free tier models: openai/gpt-oss-20b, openai/gpt-oss-120b, qwen/qwen3.8-27b)
  if (config.groqApiKey) {
    registry.set(
      'groq',
      new OpenAICompatProvider({
        name: 'groq',
        baseUrl: config.groqBaseUrl,
        apiKey: config.groqApiKey,
        isMock: false,
        defaultModels: [config.groqFastModel, config.groqModel],
      })
    );
  } else if (config.enableMockProviders) {
    registry.set(
      'groq',
      new OpenAICompatProvider({
        name: 'groq',
        baseUrl: `${mockBase}/groq/openai/v1`,
        apiKey: 'mock-groq',
        isMock: true,
        defaultModels: [config.groqFastModel, config.groqModel],
      })
    );
  }

  return registry;
}
