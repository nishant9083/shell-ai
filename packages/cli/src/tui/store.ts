import { AGENT_MESSAGE_TAG, NOTIFICATION_TURN_PREFIX } from '@shell-ai/core';
import type {
  AgentEvent,
  PermissionMode,
  ProviderMessage,
  TodoItem,
  ToolKind,
} from '@shell-ai/core';

import { formatDuration } from './format.js';

/**
 * UI state, derived only from agent events and UI actions (no shared mutable arrays).
 * Finished items move into `items` once and are printed to scrollback; everything that
 * still changes lives in the "live" fields.
 */

export type ToolStatus = 'running' | 'ok' | 'error' | 'denied';

export interface ToolView {
  id: string;
  name: string;
  kind?: ToolKind;
  input: Record<string, unknown>;
  status: ToolStatus;
  /** Live output (tail kept short). */
  output: string;
  /** Final text returned to the model. */
  result?: string;
  display?: unknown;
  reason?: string;
  /** Auto mode: the reviewer's reason for letting this call run without asking. */
  autoApproved?: string;
  startedAt: number;
  durationMs?: number;
}

/** `tip` is a quiet one-line hint, shown without spacing under the welcome card. */
export type Tone = 'info' | 'success' | 'warn' | 'error' | 'tip';

export type TranscriptItem =
  | { id: number; kind: 'banner' }
  | { id: number; kind: 'user'; text: string; queued?: boolean }
  | { id: number; kind: 'assistant'; text: string; thinking?: string }
  | { id: number; kind: 'tool'; tool: ToolView }
  | { id: number; kind: 'notice'; text: string; tone: Tone; markdown?: boolean }
  | { id: number; kind: 'error'; message: string; hint?: string }
  /** A quiet line after a turn that did real work: time, tool calls, output tokens. */
  | { id: number; kind: 'turn-summary'; ms: number; tools: number; tokens: number };

export interface ApprovalView {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  description: string;
  suggestedRule: string;
  /** Why the user is asked, e.g. the auto-mode reviewer's reason. */
  note?: string;
  /** The subagent asking; absent for the main agent. */
  agent?: string;
  /** Before/after text for file changes, to render a diff. */
  diff?: { path: string; before: string; after: string };
}

export interface UsageView {
  contextUsed: number;
  contextWindow: number;
  tokensPerSecond?: number;
}

export interface AppState {
  items: TranscriptItem[];
  streaming: string;
  thinking: string;
  running: ToolView[];
  busy: boolean;
  turnStartedAt?: number;
  status?: string;
  todos: TodoItem[];
  usage?: UsageView;
  /** The effective context window, shown before the first reply has usage data. */
  contextWindow?: number;
  /** Tool calls and output tokens in the current turn, for the turn summary. */
  turnTools?: number;
  turnTokens?: number;
  mode: PermissionMode;
  model: string;
  branch?: string;
  sessionId: string;
  queued: string[];
  /** The running subagent and what it is doing, for the status line. */
  agentStatus?: string;
  approval?: ApprovalView;
  /** Tool inputs seen in approval requests, for tools that are then denied. */
  approvalInputs: Record<string, Record<string, unknown>>;
  /** Auto-mode reviewer reasons for calls it let through, until the tool starts. */
  autoApproved: Record<string, string>;
  showThinking: boolean;
  verbose: boolean;
  /** Transient one-line hint shown under the prompt (e.g. "Press Ctrl+C again to exit"). */
  hint?: string;
}

export type Action =
  | { type: 'agent'; event: AgentEvent }
  | { type: 'user'; text: string }
  | { type: 'turn-start' }
  | { type: 'agent-status'; agentStatus?: string }
  | { type: 'notice'; text: string; tone?: Tone; markdown?: boolean }
  | { type: 'error'; message: string; hint?: string }
  | { type: 'approval'; approval?: ApprovalView }
  | { type: 'queue'; queued: string[] }
  | { type: 'patch'; patch: Partial<AppState> }
  | { type: 'append-tool'; tool: ToolView }
  | { type: 'clear-transcript' }
  | { type: 'load-history'; messages: ProviderMessage[] };

let nextId = 1;
const id = () => nextId++;

/** What the user typed, without attached memories and file contents. */
export function displayUserText(content: string): string {
  let text = content.replace(/^<memory>[\s\S]*?<\/memory>\s*/, '');
  const attached = [...text.matchAll(/<(?:file|directory) path="([^"]+)"/g)].map(m => m[1]);
  text = text.replace(/\n*<(file|directory) path="[^"]*"[^>]*>[\s\S]*?<\/\1>/g, '').trim();
  return attached.length ? `${text}\n(attached: ${attached.join(', ')})` : text;
}

/**
 * For a message from a subagent (or a turn that hands such messages to the main agent), one
 * line per message saying who it is from and what happened; undefined for other messages.
 */
export function agentMessageNotice(content: string): string | undefined {
  const text = displayUserText(content);
  if (!text.startsWith(AGENT_MESSAGE_TAG) && !text.startsWith(NOTIFICATION_TURN_PREFIX))
    return undefined;
  const lines = [...text.matchAll(/<agent_message from="([^"]+)"[^>]*>\n([^\n]*)/g)].map(m =>
    m[1] === 'main' ? 'Message to a subagent' : m[2].replace(/:$/, '')
  );
  return lines.join('\n') || undefined;
}

/** Rebuild transcript items from saved conversation messages (for resumed sessions). */
export function messagesToItems(messages: ProviderMessage[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  for (const message of messages) {
    if (message.role === 'user') {
      const fromAgent = agentMessageNotice(message.content);
      if (message.content.startsWith('<conversation_summary>')) {
        items.push({
          id: id(),
          kind: 'notice',
          tone: 'info',
          text: 'Earlier conversation was summarized.',
        });
      } else if (fromAgent) {
        items.push({ id: id(), kind: 'notice', tone: 'info', text: fromAgent });
      } else {
        items.push({ id: id(), kind: 'user', text: displayUserText(message.content) });
      }
    } else if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        calls.set(call.id, {
          name: call.name,
          input: typeof call.arguments === 'string' ? {} : call.arguments,
        });
      }
      if (
        message.content.trim() &&
        message.content !== 'Understood. I will continue from this summary.'
      ) {
        items.push({ id: id(), kind: 'assistant', text: message.content });
      }
    } else if (message.role === 'tool') {
      const call = calls.get(message.toolCallId);
      const failed = message.content.startsWith('Error:');
      items.push({
        id: id(),
        kind: 'tool',
        tool: {
          id: message.toolCallId,
          name: call?.name ?? message.toolName,
          input: call?.input ?? {},
          status: failed ? 'error' : 'ok',
          output: '',
          result: message.content,
          reason: failed ? message.content.replace(/^Error:\s*/, '').split('\n')[0] : undefined,
          startedAt: 0,
        },
      });
    }
  }
  return items;
}

export function initialState(
  init: Pick<AppState, 'model' | 'mode' | 'sessionId' | 'branch'>
): AppState {
  return {
    items: [{ id: id(), kind: 'banner' }],
    streaming: '',
    thinking: '',
    running: [],
    busy: false,
    todos: [],
    queued: [],
    approvalInputs: {},
    autoApproved: {},
    showThinking: false,
    verbose: false,
    ...init,
  };
}

const MAX_LIVE_OUTPUT = 4000;

function finishTurn(state: AppState): AppState {
  // Tools still marked running when the turn ends were interrupted.
  const interrupted: TranscriptItem[] = state.running.map(tool => ({
    id: id(),
    kind: 'tool',
    tool: {
      ...tool,
      status: 'error',
      reason: 'cancelled',
      durationMs: Date.now() - tool.startedAt,
    },
  }));
  return {
    ...state,
    items: [...state.items, ...interrupted],
    streaming: '',
    thinking: '',
    running: [],
    busy: false,
    status: undefined,
    turnStartedAt: undefined,
    approval: undefined,
    approvalInputs: {},
    autoApproved: {},
  };
}

function reduceAgentEvent(state: AppState, event: AgentEvent): AppState {
  switch (event.type) {
    case 'turn_start':
      return { ...state, model: event.model };
    case 'text_delta':
      return { ...state, streaming: state.streaming + event.text, status: undefined };
    case 'thinking_delta':
      return { ...state, thinking: state.thinking + event.text, status: undefined };
    case 'assistant_message':
      return {
        ...state,
        items: [
          ...state.items,
          { id: id(), kind: 'assistant', text: event.text, thinking: event.thinking },
        ],
        streaming: '',
        thinking: '',
      };
    case 'tool_start':
      return {
        ...state,
        // Text streamed before a tool call without an assistant_message is dropped here.
        streaming: '',
        thinking: '',
        running: [
          ...state.running,
          {
            id: event.id,
            name: event.name,
            kind: event.kind,
            input: event.input,
            status: 'running',
            output: '',
            startedAt: Date.now(),
            autoApproved: state.autoApproved[event.id],
          },
        ],
      };
    case 'tool_reviewed':
      return event.allowed
        ? { ...state, autoApproved: { ...state.autoApproved, [event.id]: event.reason } }
        : state;
    case 'tool_output':
      return {
        ...state,
        running: state.running.map(t =>
          t.id === event.id ? { ...t, output: (t.output + event.text).slice(-MAX_LIVE_OUTPUT) } : t
        ),
      };
    case 'tool_end': {
      state = { ...state, turnTools: (state.turnTools ?? 0) + 1 };
      const tool = state.running.find(t => t.id === event.id);
      const finished: ToolView = {
        ...(tool ?? {
          id: event.id,
          name: event.name,
          input: {},
          output: '',
          startedAt: Date.now(),
        }),
        status: event.result.ok ? 'ok' : 'error',
        result: event.result.content,
        display: event.result.display,
        reason: event.result.error,
        durationMs: event.durationMs,
      };
      return {
        ...state,
        running: state.running.filter(t => t.id !== event.id),
        items: [...state.items, { id: id(), kind: 'tool', tool: finished }],
      };
    }
    case 'tool_denied':
      return {
        ...state,
        items: [
          ...state.items,
          {
            id: id(),
            kind: 'tool',
            tool: {
              id: event.id,
              name: event.name,
              input: state.approvalInputs[event.id] ?? {},
              status: 'denied',
              output: '',
              reason: event.reason,
              startedAt: Date.now(),
            },
          },
        ],
      };
    case 'todos':
      return { ...state, todos: event.items };
    case 'usage':
      return {
        ...state,
        turnTokens: (state.turnTokens ?? 0) + (event.usage.completionTokens ?? 0),
        usage: {
          contextUsed: state.usage?.contextUsed ?? event.contextUsed,
          contextWindow: state.usage?.contextWindow ?? event.contextWindow,
          tokensPerSecond: event.usage.tokensPerSecond,
        },
      };
    case 'context':
      // The gauge measures the prompt against its room (window less the reply reserve),
      // the same measure auto-compaction uses, so it reads about 80% when that starts.
      return {
        ...state,
        usage: {
          contextUsed: event.used,
          contextWindow: event.limit,
          tokensPerSecond: state.usage?.tokensPerSecond,
        },
      };
    case 'compaction':
      return {
        ...state,
        items: [
          ...state.items,
          {
            id: id(),
            kind: 'notice',
            tone: 'info',
            text:
              event.method === 'summary'
                ? `Summarized earlier conversation to free up context (~${event.beforeTokens} → ~${event.afterTokens} tokens)`
                : `Removed old tool output to free up context (~${event.beforeTokens} → ~${event.afterTokens} tokens)`,
          },
        ],
      };
    case 'status':
      return { ...state, status: event.message };
    case 'agent_message': {
      const text = agentMessageNotice(event.text);
      return text
        ? { ...state, items: [...state.items, { id: id(), kind: 'notice', tone: 'info', text }] }
        : state;
    }
    case 'error':
      return {
        ...state,
        items: [
          ...state.items,
          { id: id(), kind: 'error', message: event.error.message, hint: event.error.hint },
        ],
      };
    case 'done': {
      const ms = state.turnStartedAt ? Date.now() - state.turnStartedAt : 0;
      const tools = state.turnTools ?? 0;
      const ended = finishTurn(state);
      if (event.reason === 'cancelled') {
        ended.items = [
          ...ended.items,
          {
            id: id(),
            kind: 'notice',
            tone: 'warn',
            text: ms >= 1000 ? `Interrupted after ${formatDuration(ms)}` : 'Interrupted',
          },
        ];
      } else if (tools > 0 || ms >= 5000) {
        ended.items = [
          ...ended.items,
          { id: id(), kind: 'turn-summary', ms, tools, tokens: state.turnTokens ?? 0 },
        ];
      }
      // A finished plan is no longer interesting; keep it while work remains.
      if (ended.todos.length > 0 && ended.todos.every(t => t.status === 'completed'))
        ended.todos = [];
      return ended;
    }
    default:
      return state;
  }
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'agent':
      return reduceAgentEvent(state, action.event);
    case 'user':
      return { ...state, items: [...state.items, { id: id(), kind: 'user', text: action.text }] };
    case 'turn-start':
      return {
        ...state,
        busy: true,
        turnStartedAt: Date.now(),
        turnTools: 0,
        turnTokens: 0,
        streaming: '',
        thinking: '',
        status: undefined,
      };
    case 'notice':
      return {
        ...state,
        items: [
          ...state.items,
          {
            id: id(),
            kind: 'notice',
            text: action.text,
            tone: action.tone ?? 'info',
            markdown: action.markdown,
          },
        ],
      };
    case 'error':
      return {
        ...state,
        items: [
          ...state.items,
          { id: id(), kind: 'error', message: action.message, hint: action.hint },
        ],
      };
    case 'approval':
      return {
        ...state,
        approval: action.approval,
        approvalInputs: action.approval
          ? { ...state.approvalInputs, [action.approval.toolCallId]: action.approval.input }
          : state.approvalInputs,
      };
    case 'queue':
      return { ...state, queued: action.queued };
    case 'agent-status':
      return { ...state, agentStatus: action.agentStatus };
    case 'patch':
      return { ...state, ...action.patch };
    case 'append-tool':
      return { ...state, items: [...state.items, { id: id(), kind: 'tool', tool: action.tool }] };
    case 'load-history':
      return { ...state, items: [...state.items, ...messagesToItems(action.messages)] };
    case 'clear-transcript':
      return { ...state, items: [{ id: id(), kind: 'banner' }], todos: [], usage: undefined };
    default:
      return state;
  }
}
