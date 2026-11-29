import { ConfigManager, MCPManager } from '@shell-ai/core';

export interface AgentChatProps {
  configManager: ConfigManager;
  mcpManager: MCPManager;
  /** Session id (or prefix) to resume, or `latest`. */
  resume?: string;
  /** Extra text appended to the system prompt. */
  appendSystemPrompt?: string;
}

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

export interface AgentAction {
  type: 'thinking' | 'tool_call' | 'confirmation' | 'progress';
  content: string;
  tool?: string;
  parameters?: Record<string, unknown>;
  progress?: {
    current: number;
    total: number;
    phase?: string;
  };
}
