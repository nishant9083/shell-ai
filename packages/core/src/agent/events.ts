import { ShellAIError } from '../errors/index.js';
import { Usage } from '../provider/types.js';
import { AgentTool, TodoItem, ToolKind, ToolResult } from '../tools/tool.js';

/**
 * Everything the agent does is reported as a stream of events. The interactive UI,
 * headless mode, logs and tests all consume this same stream.
 */
export type AgentEvent =
  | { type: 'turn_start'; turnId: string; model: string }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  /** A complete assistant message (text after any tool-call blocks were removed). */
  | { type: 'assistant_message'; text: string; thinking?: string }
  | { type: 'tool_start'; id: string; name: string; kind: ToolKind; input: Record<string, unknown> }
  | { type: 'tool_end'; id: string; name: string; result: ToolResult; durationMs: number }
  | { type: 'tool_denied'; id: string; name: string; reason: string }
  /** Auto mode: the reviewer model let a call through, or passed it on to the user. */
  | { type: 'tool_reviewed'; id: string; name: string; allowed: boolean; reason: string }
  /** Live output from a running tool (e.g. shell stdout/stderr). */
  | { type: 'tool_output'; id: string; name: string; text: string }
  /** The agent's checklist changed. */
  | { type: 'todos'; items: TodoItem[] }
  | { type: 'usage'; usage: Usage; contextUsed: number; contextWindow: number }
  /**
   * How full the prompt is: tokens in use against the room for the prompt (the context
   * window less the space kept for the reply). Estimated before each model call, then
   * the server's count after it. Auto-compaction starts at 80% of the limit.
   */
  | { type: 'context'; used: number; limit: number; estimated: boolean }
  /** The conversation was shrunk to fit the context window. */
  | {
      type: 'compaction';
      method: 'prune' | 'summary';
      beforeTokens: number;
      afterTokens: number;
    }
  /** A message from another agent was added to the conversation (see AGENT_MESSAGE_TAG). */
  | { type: 'agent_message'; text: string }
  /** Transient notice, e.g. a retry. */
  | { type: 'status'; message: string }
  | { type: 'error'; error: ShellAIError }
  | { type: 'done'; reason: TurnEndReason };

export type TurnEndReason = 'complete' | 'cancelled' | 'max_steps' | 'loop_detected' | 'error';

export interface ApprovalRequest {
  toolCallId: string;
  tool: AgentTool;
  input: Record<string, unknown>;
  /** Human-readable description of what will happen. */
  description: string;
  /** Rule the user can choose to allow similar calls for the session. */
  suggestedRule: string;
  /** Why the user is asked, when there is more to say (e.g. the auto-mode reviewer's reason). */
  note?: string;
  /** The subagent that wants to make the call; absent for the main agent. */
  agent?: string;
}

export type ApprovalResponse =
  | { decision: 'allow_once' }
  | { decision: 'allow_session'; rule?: string }
  | {
      decision: 'deny';
      feedback?: string;
      /** Why it was denied when no person decided (e.g. non-interactive mode). */
      reason?: string;
      /** What the model is told instead of the default "the user denied this". */
      modelMessage?: string;
    };
