import { Ollama, Message as OllamaMessage, Tool as OllamaTool } from 'ollama';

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
  ToolCallRequest,
  imageBase64,
} from './types.js';

let callCounter = 0;
const newCallId = () => `call_${Date.now().toString(36)}_${(callCounter++).toString(36)}`;

function toOllamaMessage(message: ProviderMessage): OllamaMessage {
  switch (message.role) {
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content,
        // Reasoning models' chat templates expect the earlier thinking back on tool-call
        // turns; without it some (e.g. Qwen) put the final answer in the thinking field.
        thinking: message.thinking,
        tool_calls: message.toolCalls?.map(call => ({
          function: {
            name: call.name,
            arguments: typeof call.arguments === 'string' ? {} : call.arguments,
          },
        })),
      };
    case 'tool':
      return {
        role: 'tool',
        content: message.content,
        tool_name: message.toolName,
        images: message.images?.map(imageBase64),
      };
    case 'user':
      return { role: 'user', content: message.content, images: message.images?.map(imageBase64) };
    default:
      return { role: message.role, content: message.content };
  }
}

/** Map transport and HTTP errors to typed errors. */
export function mapOllamaError(error: unknown, baseUrl: string, model?: string): ShellAIError {
  if (error instanceof ShellAIError) return error;
  if (isAbortError(error)) return new UserAbortError();
  const err = error as { status_code?: number; message?: string; cause?: { code?: string } };
  const message = err?.message ?? String(error);
  if (err?.status_code === 404 || /model .*not found|try pulling it/i.test(message)) {
    return new ModelNotFoundError(model ?? 'unknown', error);
  }
  if (isContextOverflowMessage(message)) return new ContextOverflowError(error);
  if (
    /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|socket hang up/i.test(message) ||
    /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET/.test(err?.cause?.code ?? '')
  ) {
    return new ProviderUnavailableError(baseUrl, error);
  }
  const retryable = typeof err?.status_code === 'number' && err.status_code >= 500;
  return new ShellAIError('PROVIDER_ERROR', `Model server error: ${message}`, {
    retryable,
    cause: error,
  });
}

function readContextLength(modelInfo: unknown): number | undefined {
  const entries: [string, unknown][] =
    modelInfo instanceof Map ? Array.from(modelInfo.entries()) : Object.entries(modelInfo ?? {});
  const match = entries.find(([key]) => key.endsWith('.context_length'));
  return match && typeof match[1] === 'number' ? match[1] : undefined;
}

export interface OllamaProviderOptions {
  baseUrl: string;
  /** How long Ollama keeps the model loaded after a request. */
  keepAlive?: string | number;
}

export class OllamaProvider implements Provider {
  readonly id = 'ollama';
  readonly baseUrl: string;
  private client: Ollama;
  private keepAlive: string | number;
  private infoCache = new Map<string, ModelInfo>();

  constructor(options: OllamaProviderOptions) {
    this.baseUrl = options.baseUrl;
    this.keepAlive = options.keepAlive ?? '30m';
    this.client = new Ollama({ host: options.baseUrl });
  }

  async *chat(request: ChatRequest): AsyncIterable<StreamChunk> {
    const { signal } = request;
    if (signal?.aborted) throw new UserAbortError();

    const tools: OllamaTool[] | undefined = request.tools?.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as OllamaTool['function']['parameters'],
      },
    }));

    let stream;
    try {
      stream = await this.client.chat({
        model: request.model,
        messages: request.messages.map(toOllamaMessage),
        tools: tools && tools.length > 0 ? tools : undefined,
        think: request.think,
        stream: true,
        keep_alive: this.keepAlive,
        options: {
          temperature: request.options?.temperature,
          num_ctx: request.options?.contextWindow,
          num_predict: request.options?.maxTokens,
        },
      });
    } catch (error) {
      throw mapOllamaError(error, this.baseUrl, request.model);
    }

    const onAbort = () => stream.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for await (const part of stream) {
        if (part.message?.thinking) yield { type: 'thinking', text: part.message.thinking };
        if (part.message?.content) yield { type: 'text', text: part.message.content };
        for (const call of part.message?.tool_calls ?? []) {
          const toolCall: ToolCallRequest = {
            id: newCallId(),
            name: call.function.name,
            arguments: (call.function.arguments ?? {}) as Record<string, unknown>,
          };
          yield { type: 'tool_call', call: toolCall };
        }
        if (part.done) {
          const durationMs = part.eval_duration ? part.eval_duration / 1e6 : undefined;
          yield {
            type: 'done',
            reason: part.done_reason,
            usage: {
              promptTokens: part.prompt_eval_count ?? 0,
              completionTokens: part.eval_count ?? 0,
              durationMs,
              tokensPerSecond:
                durationMs && part.eval_count ? part.eval_count / (durationMs / 1000) : undefined,
            },
          };
        }
      }
    } catch (error) {
      if (signal?.aborted) throw new UserAbortError();
      throw mapOllamaError(error, this.baseUrl, request.model);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const response = await this.client.list();
      return response.models.map(model => ({
        name: model.name,
        parameterSize: model.details?.parameter_size,
        family: model.details?.family,
        sizeBytes: model.size,
        // /api/tags does not report capabilities; getModelInfo() does.
        capabilities: { tools: true, vision: false, thinking: false },
      }));
    } catch (error) {
      throw mapOllamaError(error, this.baseUrl);
    }
  }

  async getModelInfo(model: string): Promise<ModelInfo> {
    const cached = this.infoCache.get(model);
    if (cached) return cached;
    try {
      const show = await this.client.show({ model });
      const caps = new Set<string>(
        ((show as unknown as { capabilities?: string[] }).capabilities ?? []).map(c =>
          c.toLowerCase()
        )
      );
      const info: ModelInfo = {
        name: model,
        contextLength: readContextLength(show.model_info),
        parameterSize: show.details?.parameter_size,
        family: show.details?.family,
        // Older Ollama versions do not report capabilities; assume tool support then.
        capabilities: {
          tools: caps.size === 0 || caps.has('tools'),
          vision: caps.has('vision'),
          thinking: caps.has('thinking'),
        },
      };
      this.infoCache.set(model, info);
      return info;
    } catch (error) {
      throw mapOllamaError(error, this.baseUrl, model);
    }
  }

  async embed(model: string, texts: string[]): Promise<number[][]> {
    try {
      const response = await this.client.embed({
        model,
        input: texts,
        truncate: true,
        keep_alive: this.keepAlive,
      });
      return response.embeddings;
    } catch (error) {
      throw mapOllamaError(error, this.baseUrl, model);
    }
  }

  async checkConnection(): Promise<boolean> {
    try {
      await this.client.list();
      return true;
    } catch {
      return false;
    }
  }
}
