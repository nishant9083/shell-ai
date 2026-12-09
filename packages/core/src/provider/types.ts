/**
 * Provider-neutral chat types. Every model backend (Ollama, OpenAI-compatible servers)
 * is adapted to these, so the agent loop never depends on a specific SDK.
 */

export type JSONSchema = Record<string, unknown>;

export interface ToolCallRequest {
  id: string;
  name: string;
  /** Parsed arguments, or the raw string when the model produced unparseable JSON. */
  arguments: Record<string, unknown> | string;
}

/**
 * Images are data URLs (`data:image/png;base64,…`); plain base64 is read as PNG. They are
 * sent only to models that can see images.
 */
export type ProviderMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; images?: string[] }
  | { role: 'assistant'; content: string; thinking?: string; toolCalls?: ToolCallRequest[] }
  | { role: 'tool'; content: string; toolCallId: string; toolName: string; images?: string[] };

/** The base64 payload of an image given as a data URL or as plain base64. */
export function imageBase64(image: string): string {
  return image.startsWith('data:') ? image.slice(image.indexOf(',') + 1) : image;
}

/** An image as a data URL; plain base64 is taken to be PNG. */
export function imageDataUrl(image: string): string {
  return image.startsWith('data:') ? image : `data:image/png;base64,${image}`;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JSONSchema;
}

export interface ChatOptions {
  temperature?: number;
  /** Context window in tokens. */
  contextWindow?: number;
  /** Max tokens to generate. */
  maxTokens?: number;
}

export interface ChatRequest {
  model: string;
  messages: ProviderMessage[];
  tools?: ToolSpec[];
  options?: ChatOptions;
  /** Ask a reasoning model to think; ignored by models that cannot. */
  think?: boolean;
  signal?: AbortSignal;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  /** Generation time in ms, when reported. */
  durationMs?: number;
  tokensPerSecond?: number;
}

export type StreamChunk =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; call: ToolCallRequest }
  | { type: 'done'; usage?: Usage; reason?: string };

export interface ModelCapabilities {
  tools: boolean;
  vision: boolean;
  thinking: boolean;
}

export interface ModelInfo {
  name: string;
  contextLength?: number;
  capabilities: ModelCapabilities;
  parameterSize?: string;
  family?: string;
  sizeBytes?: number;
}

export interface Provider {
  readonly id: string;
  readonly baseUrl: string;
  chat(request: ChatRequest): AsyncIterable<StreamChunk>;
  listModels(): Promise<ModelInfo[]>;
  getModelInfo(model: string): Promise<ModelInfo>;
  checkConnection(): Promise<boolean>;
  /** Embed texts with an embedding model (optional; used by the semantic index). */
  embed?(model: string, texts: string[], signal?: AbortSignal): Promise<number[][]>;
}
