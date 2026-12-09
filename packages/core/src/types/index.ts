// Common types used throughout Shell AI
export interface ChatMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp: Date;
  toolCall?: {
    tool: string;
    status: boolean;
    parameters?: Record<string, unknown>;
    result?: any;
  };
  display: boolean;
}

export interface ChatSession {
  id: string;
  messages: ChatMessage[];
  model: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AIModel {
  name: string;
  size: string;
  parameter_size: string;
  quantization_level: string;
  modified_at: string;
  digest: string;
  details?: {
    parent_model?: string;
    format?: string;
    family?: string;
    families?: string[];
    parameter_size?: string;
    quantization_level?: string;
  };
}

/** @deprecated v1 tool result shape; use ToolResult from tools/tool. */
export interface LegacyToolResult {
  success: boolean;
  data?: unknown;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (params: Record<string, unknown>) => Promise<LegacyToolResult>;
}

export interface Plugin {
  name: string;
  version: string;
  description: string;
  tools?: Tool[];
  commands?: SlashCommand[];
  initialize?: () => Promise<void>;
  cleanup?: () => Promise<void>;
}

export interface SlashCommand {
  name: string;
  description: string;
  aliases?: string[];
  parameters?: Record<string, unknown>;
  execute: (args: string[], context: CommandContext) => Promise<void>;
}

export interface CommandContext {
  config: AppConfig;
  session: ChatSession;
  output: (message: string) => void;
  error: (message: string) => void;
}

export interface AppConfig {
  /** Model server type. `ollama` (default) or any OpenAI-compatible server. */
  provider?: 'ollama' | 'openai-compat';
  /** Model server URL (kept as `ollamaUrl` for v1 config compatibility). */
  ollamaUrl: string;
  /** API key for OpenAI-compatible servers that need one. */
  apiKey?: string;
  /** Tool permission policy. */
  permissions?: {
    /** manual, auto (default), plan or bypass. The pre-2.0 names default and acceptEdits still work. */
    mode?: 'manual' | 'auto' | 'plan' | 'bypass' | 'default' | 'acceptEdits';
    /** Rules like `shell(npm test*)` or `web_fetch(https://docs.python.org/**)`. */
    allow?: string[];
    deny?: string[];
  };
  /** Ask reasoning models to think before answering (default true). */
  think?: boolean;
  /** Optional smaller model for summaries and subagents (defaults to currentModel). */
  models?: { fast?: string; embed?: string };
  /**
   * Models that can see images, by name or glob pattern (e.g. `qwen2.5-vl*`). Needed for
   * OpenAI-compatible servers, which do not report it; Ollama detects vision itself.
   */
  visionModels?: string[];
  /** User hooks (see extensions/hooks.ts). */
  hooks?: Partial<
    Record<
      'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop',
      { matcher?: string; command: string; timeout?: number }[]
    >
  >;
  /** Repository map in the system prompt (default on; budget scales with the model). */
  repoMap?: { enabled?: boolean; maxTokens?: number };
  /** Terminal UI color theme: dark, light, high-contrast or mono. */
  theme?: string;
  currentModel: string;
  /** Max tokens the model may generate per response (Ollama num_predict). */
  maxTokens: number;
  /** Context window in tokens (Ollama num_ctx); capped at the model's own limit. */
  contextWindow: number;
  temperature: number;
  systemPrompt: string;
  workingDirectory: string;
  enabledTools: string[];
  plugins: string[];
  memory: {
    maxMessages: number;
    persistToFile: boolean;
    filePath?: string;
  };
}

export interface FileOperation {
  type: 'read' | 'write' | 'edit' | 'delete' | 'search';
  path: string;
  content?: string;
  searchPattern?: string;
  lineNumbers?: { start: number; end?: number };
}

export interface ShellCommand {
  command: string;
  args: string[];
  workingDirectory?: string;
  timeout?: number;
}

export interface MemoryItem {
  id: string;
  type: 'conversation' | 'file' | 'context' | 'command';
  content: string;
  timestamp: Date;
  metadata?: Record<string, unknown>;
  relevanceScore?: number;
}

export interface AgentCallbacks {
  onThinking: (thought: string) => void;
  onToolCall: (tool: string, params: Record<string, unknown>) => void;
  onConfirmation: (content: string) => Promise<boolean>;
  onResponse: (message: ChatMessage) => void;
  onError: (error: string) => void;
}

export interface MCPAuthConfig {
  type: 'bearer' | 'basic' | 'api_key' | 'oauth2' | 'custom';
  // For Bearer token authentication
  token?: string;
  // For Basic authentication
  username?: string;
  password?: string;
  // For API Key authentication
  apiKey?: string;
  apiKeyHeader?: string; // Default: 'X-API-Key'
  // For OAuth2 (simplified)
  clientId?: string;
  clientSecret?: string;
  tokenUrl?: string;
  scope?: string;
  // For custom headers
  customHeaders?: Record<string, string>;
}

export interface MCPServerConfig {
  name: string;
  command?: {
    program: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
  };
  http?: {
    url: string;
    headers?: Record<string, string>;
    auth?: MCPAuthConfig;
  };
  sse?: {
    url: string;
    headers?: Record<string, string>;
    auth?: MCPAuthConfig;
  };
  includeTools?: string[];
  excludeTools?: string[];
  enabled: boolean;
  timeout?: number;
  retryAttempts?: number;
  description?: string;
}

export interface MCPConfig {
  servers: MCPServerConfig[];
  globalTimeout: number;
  maxConcurrentConnections: number;
  enableAutoReconnect: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: any;
  serverName: string;
}

export interface MCPConnection {
  serverName: string;
  client: any;
  tools: MCPTool[];
  isConnected: boolean;
  lastError?: string;
}
