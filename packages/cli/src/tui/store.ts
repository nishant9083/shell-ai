import type { AgentEvent, PermissionMode, TodoItem, ToolKind } from '@shell-ai/core';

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
  startedAt: number;
  durationMs?: number;
}

export type Tone = 'info' | 'success' | 'warn' | 'error';

export type TranscriptItem =
  | { id: number; kind: 'banner' }
  | { id: number; kind: 'user'; text: string; queued?: boolean }
  | { id: number; kind: 'assistant'; text: string; thinking?: string }
  | { id: number; kind: 'tool'; tool: ToolView }
  | { id: number; kind: 'notice'; text: string; tone: Tone; markdown?: boolean }
  | { id: number; kind: 'error'; message: string; hint?: string };

export interface ApprovalView {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  description: string;
  suggestedRule: string;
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
  mode: PermissionMode;
  model: string;
  branch?: string;
  sessionId: string;
  queued: string[];
  approval?: ApprovalView;
  /** Tool inputs seen in approval requests, for tools that are then denied. */
  approvalInputs: Record<string, Record<string, unknown>>;
  showThinking: boolean;
  verbose: boolean;
  /** Transient one-line hint shown under the prompt (e.g. "Press Ctrl+C again to exit"). */
  hint?: string;
}

export type Action =
  | { type: 'agent'; event: AgentEvent }
  | { type: 'user'; text: string }
  | { type: 'turn-start' }
  | { type: 'notice'; text: string; tone?: Tone; markdown?: boolean }
  | { type: 'error'; message: string; hint?: string }
  | { type: 'approval'; approval?: ApprovalView }
  | { type: 'queue'; queued: string[] }
  | { type: 'patch'; patch: Partial<AppState> }
  | { type: 'append-tool'; tool: ToolView }
  | { type: 'clear-transcript' };

let nextId = 1;
const id = () => nextId++;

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
          },
        ],
      };
    case 'tool_output':
      return {
        ...state,
        running: state.running.map(t =>
          t.id === event.id ? { ...t, output: (t.output + event.text).slice(-MAX_LIVE_OUTPUT) } : t
        ),
      };
    case 'tool_end': {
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
        usage: {
          contextUsed: event.contextUsed,
          contextWindow: event.contextWindow,
          tokensPerSecond: event.usage.tokensPerSecond,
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
    case 'error':
      return {
        ...state,
        items: [
          ...state.items,
          { id: id(), kind: 'error', message: event.error.message, hint: event.error.hint },
        ],
      };
    case 'done': {
      const ended = finishTurn(state);
      if (event.reason === 'cancelled') {
        ended.items = [
          ...ended.items,
          { id: id(), kind: 'notice', tone: 'warn', text: 'Interrupted' },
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
    case 'patch':
      return { ...state, ...action.patch };
    case 'append-tool':
      return { ...state, items: [...state.items, { id: id(), kind: 'tool', tool: action.tool }] };
    case 'clear-transcript':
      return { ...state, items: [{ id: id(), kind: 'banner' }], todos: [], usage: undefined };
    default:
      return state;
  }
}
