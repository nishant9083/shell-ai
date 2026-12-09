import {
  ContextOverflowError,
  ModelNotFoundError,
  ProviderUnavailableError,
  ShellAIError,
  UserAbortError,
  isAbortError,
  isContextOverflowMessage,
} from '../errors/index.js';

import {
  ChatRequest,
  ModelInfo,
  Provider,
  ProviderMessage,
  StreamChunk,
  imageDataUrl,
} from './types.js';

/**
 * Provider for servers exposing the OpenAI chat-completions API: LM Studio, llama.cpp
 * server, vLLM, LocalAI, Ollama's /v1 endpoint.
 */

export interface OpenAICompatOptions {
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

interface PartialToolCall {
  id?: string;
  name: string;
  args: string;
}

function toOpenAIMessage(message: ProviderMessage): Record<string, unknown> {
  switch (message.role) {
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content || null,
        tool_calls: message.toolCalls?.length
          ? message.toolCalls.map(call => ({
              id: call.id,
              type: 'function',
              function: {
                name: call.name,
                arguments:
                  typeof call.arguments === 'string'
                    ? call.arguments
                    : JSON.stringify(call.arguments),
              },
            }))
          : undefined,
      };
    case 'tool':
      return { role: 'tool', content: message.content, tool_call_id: message.toolCallId };
    case 'user':
      if (message.images?.length) {
        return {
          role: 'user',
          content: [
            { type: 'text', text: message.content },
            ...message.images.map(img => ({
              type: 'image_url',
              image_url: { url: imageDataUrl(img) },
            })),
          ],
        };
      }
      return { role: 'user', content: message.content };
    default:
      return { role: message.role, content: message.content };
  }
}

/**
 * OpenAI-style tool messages carry only text, and all of them must directly follow the
 * assistant message that made the calls. Images that tools returned are therefore sent in
 * one user message after that run of tool messages.
 */
export function toOpenAIMessages(messages: ProviderMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let pending: { name: string; image: string }[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    out.push({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `Image${pending.length === 1 ? '' : 's'} returned by ${[...new Set(pending.map(p => p.name))].join(', ')} above:`,
        },
        ...pending.map(p => ({ type: 'image_url', image_url: { url: imageDataUrl(p.image) } })),
      ],
    });
    pending = [];
  };
  for (const message of messages) {
    if (message.role !== 'tool') flush();
    out.push(toOpenAIMessage(message));
    if (message.role === 'tool' && message.images?.length) {
      pending.push(...message.images.map(image => ({ name: message.toolName, image })));
    }
  }
  flush();
  return out;
}

/** Parse a Server-Sent Events byte stream into `data:` payloads. */
export async function* parseSSE(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary: number;
    while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const event = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
      const data = event
        .split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n');
      if (data) yield data;
    }
  }
  const rest = buffer.trim();
  if (rest.startsWith('data:')) yield rest.slice(5).trimStart();
}

export class OpenAICompatProvider implements Provider {
  readonly id = 'openai-compat';
  readonly baseUrl: string;
  private apiKey?: string;
  private fetchImpl: typeof fetch;

  constructor(options: OpenAICompatOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  private async request(path: string, init: RequestInit, model?: string): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1${path}`, {
        ...init,
        headers: this.headers(),
      });
    } catch (error) {
      if (isAbortError(error)) throw new UserAbortError();
      throw new ProviderUnavailableError(this.baseUrl, error);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      if (response.status === 404 && model) throw new ModelNotFoundError(model);
      if ((response.status === 400 || response.status === 413) && isContextOverflowMessage(text))
        throw new ContextOverflowError(text);
      throw new ShellAIError('PROVIDER_ERROR', `Model server error ${response.status}: ${text}`, {
        retryable: response.status >= 500 || response.status === 429,
      });
    }
    return response;
  }

  async *chat(request: ChatRequest): AsyncIterable<StreamChunk> {
    const response = await this.request(
      '/chat/completions',
      {
        method: 'POST',
        signal: request.signal,
        body: JSON.stringify({
          model: request.model,
          stream: true,
          stream_options: { include_usage: true },
          messages: toOpenAIMessages(request.messages),
          tools: request.tools?.length
            ? request.tools.map(tool => ({
                type: 'function',
                function: {
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                },
              }))
            : undefined,
          temperature: request.options?.temperature,
          max_tokens: request.options?.maxTokens,
        }),
      },
      request.model
    );
    if (!response.body) throw new ShellAIError('PROVIDER_ERROR', 'Empty response from server');

    const pending = new Map<number, PartialToolCall>();
    let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
    let finishReason: string | undefined;
    const started = Date.now();

    try {
      for await (const data of parseSSE(response.body as unknown as AsyncIterable<Uint8Array>)) {
        if (data === '[DONE]') break;
        let payload: any;
        try {
          payload = JSON.parse(data);
        } catch {
          continue;
        }
        if (payload.usage) usage = payload.usage;
        const choice = payload.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (reasoning) yield { type: 'thinking', text: String(reasoning) };
        if (delta.content) yield { type: 'text', text: String(delta.content) };
        for (const tc of delta.tool_calls ?? []) {
          const index = tc.index ?? 0;
          const entry = pending.get(index) ?? { name: '', args: '' };
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
          if (tc.function?.arguments) entry.args += tc.function.arguments;
          pending.set(index, entry);
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
    } catch (error) {
      if (request.signal?.aborted || isAbortError(error)) throw new UserAbortError();
      throw new ShellAIError('PROVIDER_ERROR', `Stream interrupted: ${String(error)}`, {
        retryable: true,
        cause: error,
      });
    }

    for (const [index, entry] of [...pending.entries()].sort((a, b) => a[0] - b[0])) {
      let args: Record<string, unknown> | string = entry.args;
      try {
        args = entry.args.trim() ? JSON.parse(entry.args) : {};
      } catch {
        // Leave as a raw string; the agent's repair step handles it.
      }
      yield {
        type: 'tool_call',
        call: {
          id: entry.id ?? `call_${index}_${Date.now().toString(36)}`,
          name: entry.name,
          arguments: args,
        },
      };
    }

    const durationMs = Date.now() - started;
    yield {
      type: 'done',
      reason: finishReason,
      usage: usage
        ? {
            promptTokens: usage.prompt_tokens ?? 0,
            completionTokens: usage.completion_tokens ?? 0,
            durationMs,
            tokensPerSecond: usage.completion_tokens
              ? usage.completion_tokens / (durationMs / 1000)
              : undefined,
          }
        : undefined,
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    const response = await this.request('/models', { method: 'GET' });
    const body = (await response.json()) as { data?: { id: string }[] };
    return (body.data ?? []).map(m => ({
      name: m.id,
      capabilities: { tools: true, vision: false, thinking: false },
    }));
  }

  async getModelInfo(model: string): Promise<ModelInfo> {
    // The OpenAI API exposes no capability metadata; assume tool support.
    return { name: model, capabilities: { tools: true, vision: false, thinking: false } };
  }

  async embed(model: string, texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const response = await this.request(
      '/embeddings',
      { method: 'POST', signal, body: JSON.stringify({ model, input: texts }) },
      model
    );
    const body = (await response.json()) as { data?: { embedding: number[]; index?: number }[] };
    return (body.data ?? []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(d => d.embedding);
  }

  async checkConnection(): Promise<boolean> {
    try {
      await this.listModels();
      return true;
    } catch {
      return false;
    }
  }
}
