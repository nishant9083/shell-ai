import { z } from 'zod';

import { AGENT_MESSAGE_TAG, Agent, HookRunnerLike } from '../agent/loop.js';
import { ApprovalRequest, ApprovalResponse } from '../agent/events.js';
import type { ToolCallReviewer } from '../permissions/auto-review.js';
import { PermissionEngine } from '../permissions/engine.js';
import { Provider } from '../provider/types.js';
import { AgentTool, ToolContext, ToolResult, defineTool, fail, ok } from '../tools/tool.js';
import { FileStateTracker } from '../tools/v2/file-state.js';
import { logger } from '../utils/logger.js';

import { MAX_SUBAGENT_STEPS, SubagentDefinition, toolsForSubagent } from './subagents.js';

/**
 * Agent-to-agent work, hub and spoke: the main agent starts subagents and talks to them;
 * subagents talk only to the main agent.
 *
 * A subagent is a long-lived instance (id like `general-1`) with its own conversation. It
 * runs in the foreground (the main agent waits for its reply) or in the background (the
 * main agent goes on, and the reply arrives later as a notification). When it replies, with
 * a report or a question, it becomes idle and can be continued with `message_agent`, which
 * keeps its history. A message to a running background subagent reaches it before its next
 * model call.
 *
 * One subagent runs at a time. That keeps local model servers responsive, and the main
 * agent and at most one subagent are the only ones changing files at once.
 */

export type SubagentStatus = 'running' | 'idle' | 'stopped' | 'failed';

export interface SubagentInfo {
  id: string;
  /** The definition it was started from, e.g. `general`. */
  agent: string;
  description: string;
  status: SubagentStatus;
  background: boolean;
  /** Tool calls and files changed in its latest run. */
  steps: number;
  changed: string[];
  /** The tool it is running now, or ran last, e.g. "edit_file src/a.ts". */
  activity?: string;
  reply?: string;
  error?: string;
  startedAt: number;
  promptTokens: number;
  completionTokens: number;
}

interface Instance extends SubagentInfo {
  def: SubagentDefinition;
  agentLoop: Agent;
  inbox: string[];
  abort: AbortController;
  done?: Promise<void>;
  stoppedBy?: 'agent' | 'user';
}

interface RunOutcome {
  reply: string;
  error?: string;
  cancelled: boolean;
}

export interface SubagentManagerOptions {
  provider: Provider;
  /** Model for subagents (e.g. a fast model); defaults to the main model. */
  model: () => string;
  /** The parent's tools (read at start, so MCP changes are picked up). */
  tools: () => AgentTool[];
  permissions: PermissionEngine;
  requestApproval: (request: ApprovalRequest) => Promise<ApprovalResponse>;
  reviewToolCall?: ToolCallReviewer;
  /** Environment and project context to give subagents (from the main system prompt). */
  context: () => string;
  /** The "Tool use" rules of the main system prompt, written for the subagent's tools. */
  toolGuide?: (tools: AgentTool[]) => string;
  contextWindow: number;
  maxTokens: number;
  temperature?: number;
  subagents: () => SubagentDefinition[];
  cwd?: () => string;
  maxSteps?: number;
  /** The user's hooks; subagents run the tool hooks and SubagentStop. */
  hooks?: HookRunnerLike;
  /** Read tracking, to forget a discarded subagent's reads. */
  files?: FileStateTracker;
  /** The main agent's current turn: subagent file changes are checkpointed under it. */
  currentTurnId?: () => string | undefined;
  /** Finished subagents kept for continuing (default 10). */
  maxKept?: number;
}

/** Starts the input of a turn that hands background subagent replies to an idle main agent. */
export const NOTIFICATION_TURN_PREFIX = 'Update from your background subagents';

/** The input for such a turn. */
export function notificationTurn(notifications: string[]): string {
  return `${NOTIFICATION_TURN_PREFIX} (not a message from the user):\n\n${notifications.join('\n\n')}`;
}

const NEXT_STEP =
  'Do not pass this on to the user as the result. Do the work yourself, or delegate a smaller, specific piece (one file or one feature) with complete instructions.';

/** The hook events a subagent's own loop may fire. */
const SUBAGENT_HOOKS = new Set(['PreToolUse', 'PostToolUse']);

export class SubagentManager {
  private instances = new Map<string, Instance>();
  private counters = new Map<string, number>();
  private notifications: string[] = [];
  private listeners = new Set<() => void>();

  constructor(private options: SubagentManagerOptions) {}

  /** Live and idle subagents, oldest first. */
  list(): SubagentInfo[] {
    return [...this.instances.values()].map(info);
  }

  get(id: string): SubagentInfo | undefined {
    const instance = this.find(id);
    return instance && info(instance);
  }

  /** The subagent running now, if any (at most one). */
  running(): SubagentInfo | undefined {
    const instance = this.runningInstance();
    return instance && info(instance);
  }

  /** Called on every change (a subagent started, used a tool, replied, stopped). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Notifications for the main agent from background subagents, oldest first. */
  takeNotifications(): string[] {
    return this.notifications.splice(0);
  }

  hasNotifications(): boolean {
    return this.notifications.length > 0;
  }

  /** Tokens used by all subagents this session. */
  usage(): { promptTokens: number; completionTokens: number } {
    let promptTokens = 0;
    let completionTokens = 0;
    for (const i of this.instances.values()) {
      promptTokens += i.promptTokens;
      completionTokens += i.completionTokens;
    }
    return { promptTokens, completionTokens };
  }

  /** Resolves when no subagent is running in the background. */
  async waitForBackground(): Promise<void> {
    for (;;) {
      const running = this.runningInstance();
      if (!running?.done) return;
      await running.done;
    }
  }

  /**
   * Stop a running subagent. `by: 'user'` also tells the main agent, which did not ask
   * for it. Returns false when there is no such running subagent.
   */
  stop(id: string, by: 'agent' | 'user' = 'agent'): boolean {
    const instance = this.find(id);
    if (!instance || instance.status !== 'running') return false;
    instance.stoppedBy = by;
    instance.abort.abort();
    return true;
  }

  /** Stop every running subagent; returns their ids. */
  stopAll(by: 'agent' | 'user' = 'user'): string[] {
    return [...this.instances.values()]
      .filter(i => i.status === 'running' && this.stop(i.id, by))
      .map(i => i.id);
  }

  /** Start a subagent (the `task` tool). */
  async spawn(
    args: { description: string; prompt: string; agent?: string; background?: boolean },
    ctx: ToolContext
  ): Promise<ToolResult> {
    const defs = this.options.subagents();
    const def = defs.find(d => d.name === (args.agent ?? 'explore'));
    if (!def)
      return fail(
        `Unknown subagent "${args.agent}". Available: ${defs.map(d => d.name).join(', ')}`
      );
    const busy = this.busyMessage();
    if (busy) return fail(busy);

    const n = (this.counters.get(def.name) ?? 0) + 1;
    this.counters.set(def.name, n);
    const id = `${def.name}-${n}`;
    const tools = toolsForSubagent(def, this.options.tools());
    const systemPrompt = [def.systemPrompt, this.options.toolGuide?.(tools), this.options.context()]
      .filter(Boolean)
      .join('\n\n');
    const instance: Instance = {
      id,
      agent: def.name,
      description: args.description,
      status: 'running',
      background: Boolean(args.background),
      steps: 0,
      changed: [],
      startedAt: Date.now(),
      promptTokens: 0,
      completionTokens: 0,
      def,
      inbox: [],
      abort: new AbortController(),
      agentLoop: undefined as unknown as Agent,
    };
    instance.agentLoop = this.createLoop(instance, tools, systemPrompt);
    this.instances.set(id, instance);
    this.discardOld();
    ctx.emit?.({ type: 'output', text: `${id}: ${args.description}\n` });
    return this.start(instance, args.prompt, Boolean(args.background), ctx);
  }

  /** Send a message to a subagent (the `message_agent` tool). */
  async message(
    args: { to: string; message: string; background?: boolean },
    ctx: ToolContext
  ): Promise<ToolResult> {
    const instance = this.find(args.to);
    if (!instance) {
      const known = [...this.instances.keys()].join(', ');
      return fail(
        `No subagent "${args.to}".${known ? ` Known: ${known}.` : ''} Start one with task.`
      );
    }
    if (instance.status === 'running') {
      instance.inbox.push(`${AGENT_MESSAGE_TAG} from="main">\n${args.message}\n</agent_message>`);
      return ok(
        `Delivered to ${instance.id}, which is running. It sees the message before its next step; its reply arrives as a notification.`
      );
    }
    const busy = this.busyMessage();
    if (busy) return fail(busy);
    instance.status = 'running';
    instance.background = Boolean(args.background);
    instance.abort = new AbortController();
    instance.stoppedBy = undefined;
    ctx.emit?.({ type: 'output', text: `${instance.id}: continuing\n` });
    return this.start(instance, args.message, Boolean(args.background), ctx);
  }

  private busyMessage(): string | undefined {
    const running = this.runningInstance();
    if (!running) return undefined;
    return `${running.id} (${running.description}) is still running. Only one subagent runs at a time: wait for its notification, send it more instructions with message_agent, or stop it with stop_agent.`;
  }

  private start(
    instance: Instance,
    input: string,
    background: boolean,
    ctx: ToolContext
  ): Promise<ToolResult> | ToolResult {
    this.changed();
    if (background) {
      instance.done = this.run(instance, input, instance.abort.signal).then(outcome => {
        instance.done = undefined;
        this.notify(instance, outcome);
      });
      return ok(
        `Started ${instance.id} in the background. Continue with other work: its reply arrives as a notification. Send it more instructions with message_agent, or stop it with stop_agent.`,
        { agent: instance.id, background: true }
      );
    }
    return this.run(
      instance,
      input,
      AbortSignal.any([ctx.signal, instance.abort.signal]),
      ctx.emit
    ).then(outcome => {
      // Esc in the main agent stops its foreground subagent and its turn together.
      if (outcome.cancelled && ctx.signal.aborted) throw new Error('aborted');
      return this.result(instance, outcome);
    });
  }

  private createLoop(instance: Instance, tools: AgentTool[], systemPrompt: string): Agent {
    const o = this.options;
    const hooks = o.hooks;
    return new Agent({
      provider: o.provider,
      model: instance.def.model ?? o.model(),
      tools,
      permissions: o.permissions,
      systemPrompt,
      contextWindow: o.contextWindow,
      maxTokens: o.maxTokens,
      temperature: o.temperature,
      maxSteps: o.maxSteps ?? MAX_SUBAGENT_STEPS,
      autoCompact: true,
      requestApproval: request => o.requestApproval({ ...request, agent: instance.id }),
      reviewToolCall: o.reviewToolCall,
      cwd: o.cwd,
      agentId: instance.id,
      checkpointTurnId: o.currentTurnId,
      takeMessages: () => instance.inbox.splice(0),
      hooks: hooks && {
        run: (event, payload) =>
          SUBAGENT_HOOKS.has(event) ? hooks.run(event, payload) : Promise.resolve({}),
      },
    });
  }

  /** One run, continued while messages keep arriving after it would have ended. */
  private async run(
    instance: Instance,
    input: string,
    signal: AbortSignal,
    emit?: ToolContext['emit']
  ): Promise<RunOutcome> {
    instance.steps = 0;
    instance.changed = [];
    instance.reply = undefined;
    instance.error = undefined;
    const writes = new Map<string, string>();
    const changed = new Set<string>();
    let reply = '';
    let error: string | undefined;
    let cancelled = false;
    let next: string | undefined = input;
    try {
      while (next !== undefined) {
        for await (const event of instance.agentLoop.run(next, signal)) {
          if (event.type === 'tool_start') {
            instance.steps++;
            const target = String(
              event.input.path ??
                event.input.pattern ??
                event.input.command ??
                event.input.query ??
                ''
            );
            instance.activity = `${event.name} ${target}`.trim();
            if (event.kind === 'write' && typeof event.input.path === 'string')
              writes.set(event.id, event.input.path);
            emit?.({ type: 'output', text: `  ${instance.activity}\n` });
            this.changed();
          } else if (event.type === 'tool_end') {
            const file = writes.get(event.id);
            if (file && event.result.ok) changed.add(file);
          } else if (event.type === 'assistant_message') {
            reply = event.text;
          } else if (event.type === 'usage') {
            instance.promptTokens += event.usage.promptTokens;
            instance.completionTokens += event.usage.completionTokens;
          } else if (event.type === 'error') {
            error = event.error.message;
          } else if (event.type === 'done' && event.reason === 'cancelled') {
            cancelled = true;
          }
        }
        // A message that arrived after the run's last check still gets an answer.
        next =
          !cancelled && instance.inbox.length ? instance.inbox.splice(0).join('\n\n') : undefined;
      }
    } catch (err) {
      if (signal.aborted) cancelled = true;
      else error = err instanceof Error ? err.message : String(err);
    }
    instance.changed = [...changed];
    instance.reply = reply || undefined;
    instance.error = error;
    instance.status = cancelled ? 'stopped' : !reply ? 'failed' : 'idle';
    this.changed();
    void this.options.hooks
      ?.run('SubagentStop', { agent_id: instance.id, reply, reason: instance.status })
      .catch(() => undefined);
    logger.info('Subagent finished', 'subagents', {
      id: instance.id,
      status: instance.status,
      steps: instance.steps,
      changed: instance.changed,
    });
    return { reply, error, cancelled };
  }

  private activityLine(instance: Instance): string {
    const files = instance.changed.length ? instance.changed.join(', ') : 'none';
    return `This run: ${instance.steps} tool call${instance.steps === 1 ? '' : 's'}; files changed: ${files}.${
      instance.error ? ` It stopped early: ${instance.error}` : ''
    }`;
  }

  private continueHint(instance: Instance): string {
    return `To reply or continue it, use message_agent with to: "${instance.id}".`;
  }

  /** The tool result of a foreground run. */
  private result(instance: Instance, outcome: RunOutcome): ToolResult {
    const data = { agent: instance.id, steps: instance.steps, changed: instance.changed };
    if (outcome.cancelled)
      return fail(
        `${instance.id} was stopped. ${this.activityLine(instance)} ${this.continueHint(instance)}`
      );
    if (!outcome.reply)
      return fail(
        `${instance.id} did not reply${outcome.error ? `: ${outcome.error}` : ''}. ${NEXT_STEP} ${this.continueHint(instance)}`
      );
    return ok(
      `${outcome.reply}\n\n---\n${instance.id} is idle. ${this.activityLine(instance)} ${this.continueHint(instance)}`,
      data
    );
  }

  /** Tell the main agent a background run ended. */
  private notify(instance: Instance, outcome: RunOutcome): void {
    if (outcome.cancelled && instance.stoppedBy === 'agent') return; // it asked for the stop
    const head = outcome.cancelled
      ? 'was stopped by the user.'
      : outcome.reply
        ? 'replied:'
        : `did not reply${outcome.error ? `: ${outcome.error}` : ''}.`;
    const body = [
      `${instance.id} (background: ${instance.description}) ${head}`,
      outcome.reply && !outcome.cancelled ? outcome.reply : undefined,
      '---',
      this.activityLine(instance),
      outcome.reply || outcome.cancelled ? this.continueHint(instance) : NEXT_STEP,
    ]
      .filter(Boolean)
      .join('\n');
    this.notifications.push(
      `${AGENT_MESSAGE_TAG} from="${instance.id}" status="${instance.status}">\n${body}\n</agent_message>`
    );
    this.changed();
  }

  private runningInstance(): Instance | undefined {
    return [...this.instances.values()].find(i => i.status === 'running');
  }

  private find(id: string): Instance | undefined {
    return this.instances.get(id) ?? this.instances.get(id.trim().toLowerCase());
  }

  /** Keep only the most recent finished subagents. */
  private discardOld(): void {
    const max = this.options.maxKept ?? 10;
    const finished = [...this.instances.values()].filter(i => i.status !== 'running');
    for (const old of finished.slice(0, Math.max(0, this.instances.size - max))) {
      this.instances.delete(old.id);
      this.options.files?.dropAgent(old.id);
    }
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        logger.error('Subagent listener failed', 'subagents', error);
      }
    }
  }
}

function info(i: Instance): SubagentInfo {
  return {
    id: i.id,
    agent: i.agent,
    description: i.description,
    status: i.status,
    background: i.background,
    steps: i.steps,
    changed: [...i.changed],
    activity: i.activity,
    reply: i.reply,
    error: i.error,
    startedAt: i.startedAt,
    promptTokens: i.promptTokens,
    completionTokens: i.completionTokens,
  };
}

/** The main agent's tools for working with subagents: task, message_agent, stop_agent. */
export function createAgentTools(
  manager: SubagentManager,
  definitions: () => SubagentDefinition[]
): AgentTool[] {
  const list = definitions()
    .map(a => `- ${a.name}: ${a.description}`)
    .join('\n');
  const task = defineTool({
    name: 'task',
    kind: 'meta',
    description:
      'Start a subagent that works in its own context and replies with a report (or a question when it is blocked). ' +
      'Use it for broad searches or investigations that would otherwise fill your context, or for one small, well-defined change (a few files). ' +
      "Never hand it the user's whole request or a multi-part plan: split the work and delegate one piece at a time, or do it yourself. " +
      'Give complete instructions: the subagent cannot see this conversation. ' +
      'By default you wait for the reply; with background: true you continue at once and the reply arrives later as a notification. ' +
      'Only one subagent runs at a time. Each one keeps its history: continue it or answer its question with message_agent. ' +
      `The reply is input for you, not an answer for the user: check its activity line, and when the subagent declined, failed or did only part, continue yourself or give it (or a new one) a smaller, more specific piece.\nSubagents:\n${list}`,
    schema: z.object({
      description: z.string().describe('Three to six words describing the task'),
      prompt: z.string().min(10).describe('Complete, self-contained instructions for the subagent'),
      agent: z.string().optional().describe('Subagent name (default: explore)'),
      background: z
        .boolean()
        .optional()
        .describe(
          'Run in the background and continue working; the reply arrives as a notification'
        ),
    }),
    run: (args, ctx) => manager.spawn(args, ctx),
  });
  const message = defineTool({
    name: 'message_agent',
    kind: 'meta',
    description:
      'Send a message to a subagent you started, by id (e.g. "general-1"). If it is idle, it continues with its full history: answer its question, ask a follow-up, or give it the next piece of work; you get its reply like task does. ' +
      'If it is running in the background, the message reaches it before its next step.',
    schema: z.object({
      to: z.string().describe('Subagent id, e.g. "general-1"'),
      message: z.string().min(1).describe('What to tell or ask the subagent'),
      background: z
        .boolean()
        .optional()
        .describe('For an idle subagent: continue it in the background'),
    }),
    run: (args, ctx) => manager.message(args, ctx),
  });
  const stop = defineTool({
    name: 'stop_agent',
    kind: 'meta',
    description:
      'Stop a running subagent, e.g. when its work is no longer needed. It can be continued later with message_agent.',
    schema: z.object({ id: z.string().describe('Subagent id, e.g. "general-1"') }),
    async run({ id }) {
      return manager.stop(id) ? ok(`Stopping ${id}.`) : fail(`${id} is not running.`);
    },
  });
  return [task, message, stop];
}
