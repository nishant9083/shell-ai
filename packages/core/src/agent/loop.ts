import { randomUUID } from 'crypto';

import { TokenEstimator, trimToBudget } from '../context/budget.js';
import {
  extractSnapshot,
  pruneToolOutputs,
  recentTurnsStart,
  renderTranscript,
  summaryMessages,
} from '../context/compaction.js';
import { getCompressionPrompt } from '../prompts/prompts.js';
import { ShellAIError, UserAbortError, isAbortError, toShellAIError } from '../errors/index.js';
import { PermissionEngine } from '../permissions/engine.js';
import type { ToolCallReviewer } from '../permissions/auto-review.js';
import {
  coerceArguments,
  extractTextToolCalls,
  normalizeArguments,
  resolveToolName,
  textToolProtocolPrompt,
} from '../provider/toolcall-repair.js';
import {
  ChatRequest,
  ModelInfo,
  Provider,
  ProviderMessage,
  ToolCallRequest,
  Usage,
} from '../provider/types.js';
import { AgentTool, ToolResult, toToolSpec } from '../tools/tool.js';
import { logger } from '../utils/logger.js';
import type { HookEvent, HookOutcome, HookPayload } from '../extensions/hooks.js';

import { describeToolCall } from './approval.js';
import { AgentEvent, ApprovalRequest, ApprovalResponse, TurnEndReason } from './events.js';

export interface AgentOptions {
  provider: Provider;
  model: string;
  tools: AgentTool[];
  permissions: PermissionEngine;
  /** System prompt, or a function so it can reflect current state on every request. */
  systemPrompt: string | (() => string);
  /** Configured context window; capped at the model's own limit. */
  contextWindow: number;
  maxTokens: number;
  temperature?: number;
  /** Max model calls per turn. */
  maxSteps?: number;
  /** Ask reasoning models to think. */
  think?: boolean;
  requestApproval: (request: ApprovalRequest) => Promise<ApprovalResponse>;
  /** Auto mode: reviews calls that would ask, before the user is asked. */
  reviewToolCall?: ToolCallReviewer;
  cwd?: () => string;
  /** Transform the user's input before it is sent (e.g. attach retrieved memories). */
  prepareUserMessage?: (input: string) => string;
  /** Compact automatically when the conversation nears the context limit (default true). */
  autoCompact?: boolean;
  /** Fraction of the history budget that triggers compaction (default 0.8). */
  compactThreshold?: number;
  /** Turns kept verbatim when summarizing (default 2). */
  keepRecentTurns?: number;
  /** Model used to write summaries (default: the main model). */
  compactionModel?: string;
  /**
   * Called when a turn's user message is accepted, before anything runs: a checkpoint
   * taken here holds the state just before the message (see /undo). Not called when a
   * hook blocks the message, since that adds no turn to the history.
   */
  onTurnStart?: (turnId: string) => void;
  /**
   * Turn id under which this agent's tool calls record checkpoints. A subagent passes its
   * parent's current turn, so undoing that turn also reverts what the subagent changed,
   * even when it runs in the background into a later turn.
   */
  checkpointTurnId?: () => string | undefined;
  /** Identifies a subagent to its tools (for example, its own record of files it read). */
  agentId?: string;
  /**
   * Messages that arrived while the turn runs (from another agent), taken before each
   * model call and added to the conversation. Each should start with AGENT_MESSAGE_TAG.
   */
  takeMessages?: () => string[];
  /** Called with the messages of each finished turn (for session persistence). */
  onTurnComplete?: (messages: ProviderMessage[]) => void;
  /** Called when the history is replaced, e.g. by compaction or loadHistory. */
  onHistoryReplaced?: (history: ProviderMessage[]) => void;
  /** User hooks run on prompt submit, before/after tools and at the end of a turn. */
  hooks?: HookRunnerLike;
}

/**
 * Messages between agents (a notification to the main agent, or the main agent's message to
 * a running subagent) are user messages that start with this tag, so they are not mistaken
 * for the user's own messages.
 */
export const AGENT_MESSAGE_TAG = '<agent_message';

/** What the agent needs from a hook runner (see extensions/hooks.ts). */
export interface HookRunnerLike {
  run(event: HookEvent, payload: HookPayload): Promise<HookOutcome>;
}

interface ModelResult {
  text: string;
  thinking: string;
  toolCalls: ToolCallRequest[];
  usage?: Usage;
}

/** A tool call checked and ready to run, or already resolved to a result. */
type PreparedCall =
  | { call: ToolCallRequest; tool: AgentTool; input: Record<string, unknown>; result?: undefined }
  | { call: ToolCallRequest; tool?: AgentTool; input?: undefined; result: ToolResult };

const MAX_RETRIES = 2;
const SAME_FAILURE_LIMIT = 3;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new UserAbortError());
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UserAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Separate inline <think>…</think> blocks some models put in their text. */
function splitInlineThinking(text: string): { text: string; thinking: string } {
  const blocks: string[] = [];
  const cleaned = text.replace(/<think>([\s\S]*?)<\/think>/g, (_m, inner: string) => {
    blocks.push(inner.trim());
    return '';
  });
  return { text: cleaned.trim(), thinking: blocks.join('\n') };
}

function errorResult(message: string): ToolResult {
  return { ok: false, error: message, content: `Error: ${message}` };
}

/** Give unanswered tool calls a result so an interrupted turn leaves a valid history. */
export function closeOpenToolCalls(turn: ProviderMessage[]): ProviderMessage[] {
  const answered = new Set(turn.flatMap(m => (m.role === 'tool' ? [m.toolCallId] : [])));
  const closing: ProviderMessage[] = [];
  for (const message of turn) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls ?? []) {
      if (!answered.has(call.id)) {
        closing.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: 'Error: Cancelled by user',
        });
      }
    }
  }
  return closing.length > 0 ? [...turn, ...closing] : turn;
}

/**
 * The agent loop: send the conversation to the model, run the tools it asks for, feed
 * the results back, and repeat until it answers without tools. Reports progress as
 * AgentEvents.
 */
export class Agent {
  private options: AgentOptions;
  private history: ProviderMessage[] = [];
  private modelInfo: ModelInfo | null = null;
  private estimator = new TokenEstimator();
  private running = false;

  constructor(options: AgentOptions) {
    this.options = { maxSteps: 40, ...options };
  }

  get permissions(): PermissionEngine {
    return this.options.permissions;
  }

  getModel(): string {
    return this.options.model;
  }

  setModel(model: string): void {
    this.options.model = model;
    this.modelInfo = null;
  }

  setTools(tools: AgentTool[]): void {
    this.options.tools = tools;
  }

  getTools(): AgentTool[] {
    return [...this.options.tools];
  }

  updateOptions(
    updates: Partial<
      Pick<
        AgentOptions,
        'contextWindow' | 'maxTokens' | 'temperature' | 'think' | 'systemPrompt' | 'maxSteps'
      >
    >
  ): void {
    this.options = { ...this.options, ...updates };
  }

  clearHistory(): void {
    this.history = [];
  }

  getHistory(): ProviderMessage[] {
    return [...this.history];
  }

  /** Replace the history, e.g. when resuming a saved session. */
  loadHistory(messages: ProviderMessage[]): void {
    this.history = [...messages];
  }

  /**
   * Remove the most recent turn (from the last user message on), e.g. after /undo.
   * Returns the user's input for that turn, or undefined if there was none.
   */
  rewindLastTurn(): string | undefined {
    // Messages from other agents arrive as user messages inside a turn; they do not start one.
    let start = this.history.length - 1;
    while (
      start >= 0 &&
      !(
        this.history[start].role === 'user' &&
        !this.history[start].content.startsWith(AGENT_MESSAGE_TAG)
      )
    )
      start--;
    if (start < 0) return undefined;
    const removed = this.history[start].content;
    this.history = this.history.slice(0, start);
    this.options.onHistoryReplaced?.(this.getHistory());
    return removed;
  }

  /** Estimated tokens of the current history. */
  estimateHistoryTokens(): number {
    return this.estimator.estimateMessages(this.history);
  }

  /**
   * Summarize older turns into a state snapshot, keeping the most recent turns verbatim.
   * Used automatically near the context limit, and by /compact.
   */
  async *compact(
    signal: AbortSignal = new AbortController().signal,
    focus?: string
  ): AsyncGenerator<AgentEvent, boolean> {
    const keep = this.options.keepRecentTurns ?? 2;
    const split = recentTurnsStart(this.history, keep);
    const older = this.history.slice(0, split);
    if (older.length === 0) return false;

    const beforeTokens = this.estimator.estimateMessages(this.history);
    yield { type: 'status', message: 'Summarizing earlier conversation to free up context…' };
    const request: ChatRequest = {
      model: this.options.compactionModel ?? this.options.model,
      messages: [
        { role: 'system', content: getCompressionPrompt() },
        {
          role: 'user',
          content: `Summarize the conversation below into a <state_snapshot>.${focus ? ` Pay special attention to: ${focus}.` : ''}\n\n<conversation>\n${renderTranscript(older)}\n</conversation>`,
        },
      ],
      options: {
        temperature: 0.2,
        contextWindow: this.getContextWindow(),
        maxTokens: Math.min(2048, this.options.maxTokens),
      },
      signal,
    };

    let text = '';
    for await (const chunk of this.options.provider.chat(request)) {
      if (chunk.type === 'text') text += chunk.text;
    }
    const snapshot = extractSnapshot(text);
    if (!snapshot) throw new ShellAIError('PROVIDER_ERROR', 'The model returned an empty summary');

    const compacted = [...summaryMessages(snapshot), ...this.history.slice(split)];
    const afterTokens = this.estimator.estimateMessages(compacted);
    if (afterTokens >= beforeTokens) {
      // Short conversations can produce a summary longer than the original; keep it.
      logger.info('Skipped compaction: summary was not smaller', 'agent', {
        beforeTokens,
        afterTokens,
      });
      return false;
    }
    this.history = compacted;
    this.options.onHistoryReplaced?.(this.getHistory());
    logger.info('Compacted conversation', 'agent', {
      beforeTokens,
      afterTokens,
      method: 'summary',
    });
    yield { type: 'compaction', method: 'summary', beforeTokens, afterTokens };
    return true;
  }

  /** History that a summary failed to shrink; not retried until the history changes. */
  private unsummarizableHistory: ProviderMessage[] | null = null;

  private summaryWorthTrying(keep: number): boolean {
    if (this.unsummarizableHistory === this.history) return false;
    const older = this.history.slice(0, recentTurnsStart(this.history, keep));
    // A summary costs a model call and a few hundred tokens itself.
    return this.estimator.estimateMessages(older) >= 1500;
  }

  /**
   * Keep the conversation under the compaction threshold: first prune old tool outputs
   * (free), then summarize older turns (one model call).
   */
  private async *autoCompact(
    turn: ProviderMessage[],
    budget: number,
    fixed: number,
    signal: AbortSignal
  ): AsyncGenerator<AgentEvent, ProviderMessage[]> {
    if (this.options.autoCompact === false) return turn;
    // The threshold applies to the whole prompt, system prompt and tools included, the same
    // measure the context gauge shows; only the conversation part can be shrunk.
    const threshold = this.options.compactThreshold ?? 0.8;
    const limit = Math.max(budget / 2, threshold * (budget + fixed) - fixed);
    const total = () => this.estimator.estimateMessages([...this.history, ...turn]);
    const beforeTokens = total();
    if (beforeTokens <= limit) return turn;

    // Stage 1: prune large tool outputs from older turns, then from earlier steps of this turn.
    const keep = this.options.keepRecentTurns ?? 2;
    const prunedHistory = pruneToolOutputs(this.history, recentTurnsStart(this.history, keep - 1));
    let prunedCount = prunedHistory.pruned;
    if (prunedHistory.pruned > 0) {
      this.history = prunedHistory.messages;
      this.options.onHistoryReplaced?.(this.getHistory());
    }
    if (total() > limit) {
      const toolIndices = turn.flatMap((m, i) => (m.role === 'tool' ? [i] : []));
      const keepFrom = toolIndices.length > 4 ? toolIndices[toolIndices.length - 4] : 0;
      const prunedTurn = pruneToolOutputs(turn, keepFrom);
      prunedCount += prunedTurn.pruned;
      turn = prunedTurn.messages;
    }
    if (prunedCount > 0) {
      yield { type: 'compaction', method: 'prune', beforeTokens, afterTokens: total() };
    }

    // Stage 2: summarize older turns, but only when that can actually help. When the
    // current turn is what is large, summarizing earlier turns frees little, and the
    // same history would be summarized again on every step.
    if (total() > limit && this.summaryWorthTrying(keep)) {
      let compacted = false;
      try {
        compacted = yield* this.compact(signal);
      } catch (error) {
        if (isAbortError(error) || signal.aborted) throw error;
        logger.warn('Compaction failed; falling back to trimming', 'agent', error);
      }
      if (!compacted) this.unsummarizableHistory = this.history;
    }
    return turn;
  }

  isRunning(): boolean {
    return this.running;
  }

  async getModelInfo(): Promise<ModelInfo> {
    if (!this.modelInfo) {
      this.modelInfo = await this.options.provider.getModelInfo(this.options.model);
    }
    return this.modelInfo;
  }

  /** Effective context window: configured value capped at the model's limit. */
  getContextWindow(): number {
    const limit = this.modelInfo?.contextLength;
    return limit ? Math.min(this.options.contextWindow, limit) : this.options.contextWindow;
  }

  private systemPrompt(useNativeTools: boolean): string {
    const { systemPrompt, tools } = this.options;
    const base = typeof systemPrompt === 'function' ? systemPrompt() : systemPrompt;
    if (useNativeTools || tools.length === 0) return base;
    return `${base}\n\n${textToolProtocolPrompt(tools.map(toToolSpec))}`;
  }

  async *run(
    input: string,
    signal: AbortSignal = new AbortController().signal
  ): AsyncGenerator<AgentEvent> {
    if (this.running) throw new ShellAIError('PROVIDER_ERROR', 'The agent is already running');
    this.running = true;
    const turnId = randomUUID().slice(0, 8);
    let content = this.options.prepareUserMessage?.(input) ?? input;
    const failures = new Map<string, number>();
    let emptyAnswerRetried = false;
    let disableThinking = false;
    let overflowRetried = false;
    let budgetScale = 1;
    let reason: TurnEndReason = 'complete';

    yield { type: 'turn_start', turnId, model: this.options.model };

    if (this.options.hooks) {
      const submitted = await this.options.hooks.run('UserPromptSubmit', { prompt: input });
      if (submitted.block) {
        this.running = false;
        yield {
          type: 'error',
          error: new ShellAIError(
            'PERMISSION_DENIED',
            `A hook blocked this message: ${submitted.block}`
          ),
        };
        yield { type: 'done', reason: 'error' };
        return;
      }
      if (submitted.feedback)
        content = `${content}\n\n<hook_context>\n${submitted.feedback}\n</hook_context>`;
    }
    let turn: ProviderMessage[] = [{ role: 'user', content }];
    try {
      this.options.onTurnStart?.(turnId);
    } catch (error) {
      logger.error('onTurnStart failed', 'agent', error);
    }

    try {
      const info = await this.getModelInfo();
      const useNativeTools = info.capabilities.tools;
      const toolSpecs = this.options.tools.map(toToolSpec);
      const toolNames = this.options.tools.map(t => t.name);

      for (let step = 0; ; step++) {
        if (step >= (this.options.maxSteps ?? 40)) {
          reason = 'max_steps';
          yield {
            type: 'error',
            error: new ShellAIError('MAX_TURNS', `Stopped after ${step} model calls in one turn`, {
              hint: 'Ask the agent to continue, or break the task into smaller steps.',
            }),
          };
          break;
        }

        for (const message of this.options.takeMessages?.() ?? []) {
          turn.push({ role: 'user', content: message });
          yield { type: 'agent_message', text: message };
        }

        const system = this.systemPrompt(useNativeTools);
        const contextWindow = this.getContextWindow();
        const outputReserve = Math.min(this.options.maxTokens, Math.floor(contextWindow / 4));
        const fixed =
          this.estimator.estimateText(system) +
          (useNativeTools ? this.estimator.estimateTools(toolSpecs) : 0);
        // Room for the prompt: the window less the space kept for the reply. After the
        // server reported an overflow, aim lower, since the estimate was evidently short.
        const promptLimit = contextWindow - outputReserve;
        const budget = Math.max(1024, Math.floor(promptLimit * budgetScale) - fixed);
        turn = yield* this.autoCompact(turn, budget, fixed, signal);
        const conversation = trimToBudget([...this.history, ...turn], budget, this.estimator);
        const messages: ProviderMessage[] = [{ role: 'system', content: system }, ...conversation];
        yield {
          type: 'context',
          used: fixed + this.estimator.estimateMessages(conversation),
          limit: promptLimit,
          estimated: true,
        };

        const request: ChatRequest = {
          model: this.options.model,
          messages,
          tools: useNativeTools ? toolSpecs : undefined,
          // Explicit false matters: Ollama treats undefined as the model default (often thinking on).
          think: info.capabilities.thinking ? !!this.options.think && !disableThinking : undefined,
          options: {
            temperature: this.options.temperature,
            contextWindow,
            maxTokens: this.options.maxTokens,
          },
          signal,
        };

        const started = Date.now();
        let result: ModelResult;
        try {
          result = yield* this.callModel(request, signal);
        } catch (error) {
          // The prompt did not fit after all (the token estimate ran short): shrink the
          // budget, which compacts and trims harder, and try once more.
          if (
            error instanceof ShellAIError &&
            error.code === 'CONTEXT_OVERFLOW' &&
            !overflowRetried
          ) {
            overflowRetried = true;
            budgetScale = 0.6;
            logger.warn('Context overflow; retrying with a smaller prompt', 'agent', { turnId });
            yield { type: 'status', message: 'The prompt did not fit; shrinking it and retrying…' };
            continue;
          }
          throw error;
        }
        const inline = splitInlineThinking(result.text);
        let text = inline.text;
        const thinking = [result.thinking, inline.thinking].filter(Boolean).join('\n');
        let toolCalls = result.toolCalls;

        if (toolCalls.length === 0 && toolNames.length > 0) {
          const extracted = extractTextToolCalls(text, toolNames);
          if (extracted.calls.length > 0) {
            toolCalls = extracted.calls;
            text = extracted.text;
            logger.debug('Recovered tool calls from text', 'agent', {
              turnId,
              count: toolCalls.length,
            });
          }
        }

        // Some reasoning models finish after tool results with thinking but no answer.
        // Ask once more with thinking off rather than ending the turn silently.
        if (!text && toolCalls.length === 0 && step > 0 && !emptyAnswerRetried) {
          emptyAnswerRetried = true;
          disableThinking = true;
          logger.warn('Model returned no answer; retrying without thinking', 'agent', { turnId });
          yield { type: 'status', message: 'The model gave no answer; asking again…' };
          continue;
        }

        turn.push({
          role: 'assistant',
          content: text,
          thinking: thinking || undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        });
        if (text) yield { type: 'assistant_message', text, thinking: thinking || undefined };

        if (result.usage) {
          const chars = messages.reduce((n, m) => n + m.content.length, 0);
          this.estimator.calibrate(chars, result.usage.promptTokens);
          yield {
            type: 'usage',
            usage: result.usage,
            contextUsed: result.usage.promptTokens + result.usage.completionTokens,
            contextWindow,
          };
          yield {
            type: 'context',
            used: result.usage.promptTokens + result.usage.completionTokens,
            limit: contextWindow - outputReserve,
            estimated: false,
          };
        }
        logger.info('Model call', 'agent', {
          turnId,
          ...(this.options.agentId ? { agentId: this.options.agentId } : {}),
          step,
          model: this.options.model,
          ms: Date.now() - started,
          promptTokens: result.usage?.promptTokens,
          completionTokens: result.usage?.completionTokens,
          tokensPerSecond: result.usage?.tokensPerSecond,
          toolCalls: toolCalls.map(c => c.name),
        });

        if (toolCalls.length === 0) {
          // A message that arrived during the final answer still gets a response.
          const late = this.options.takeMessages?.() ?? [];
          if (late.length === 0) break;
          for (const message of late) {
            turn.push({ role: 'user', content: message });
            yield { type: 'agent_message', text: message };
          }
          continue;
        }

        const outcome = yield* this.executeTools(toolCalls, signal, failures, turnId, input);
        turn.push(...outcome.messages);
        if (outcome.loop) {
          reason = 'loop_detected';
          const error =
            outcome.loop === 'denied'
              ? new ShellAIError(
                  'LOOP_DETECTED',
                  'The agent kept proposing a tool call that was denied',
                  {
                    hint: 'Stopped so it does not keep asking. Tell it what to do instead, or allow the call.',
                  }
                )
              : new ShellAIError('LOOP_DETECTED', 'The agent kept repeating a failing tool call', {
                  hint: 'Stopped to avoid a loop. Rephrase the request or give more detail.',
                });
          yield { type: 'error', error };
          break;
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) {
        reason = 'cancelled';
      } else {
        reason = 'error';
        const shellError = toShellAIError(error);
        logger.error(shellError.message, 'agent', { turnId, code: shellError.code, error });
        yield { type: 'error', error: shellError };
      }
    } finally {
      const finished = closeOpenToolCalls(turn);
      // Bound memory use; each request trims further to fit the context window.
      this.history = trimToBudget(
        [...this.history, ...finished],
        this.getContextWindow() * 3,
        this.estimator
      );
      this.running = false;
      try {
        this.options.onTurnComplete?.(finished);
      } catch (error) {
        logger.error('onTurnComplete failed', 'agent', error);
      }
    }

    void this.options.hooks?.run('Stop', { reason }).catch(() => undefined);
    yield { type: 'done', reason };
  }

  /** One model call, streamed, with retries for transient failures before any output. */
  private async *callModel(
    request: ChatRequest,
    signal: AbortSignal
  ): AsyncGenerator<AgentEvent, ModelResult> {
    for (let attempt = 0; ; attempt++) {
      const result: ModelResult = { text: '', thinking: '', toolCalls: [] };
      let emitted = false;
      try {
        for await (const chunk of this.options.provider.chat(request)) {
          switch (chunk.type) {
            case 'text':
              emitted = true;
              result.text += chunk.text;
              yield { type: 'text_delta', text: chunk.text };
              break;
            case 'thinking':
              emitted = true;
              result.thinking += chunk.text;
              yield { type: 'thinking_delta', text: chunk.text };
              break;
            case 'tool_call':
              result.toolCalls.push(chunk.call);
              break;
            case 'done':
              result.usage = chunk.usage;
              break;
          }
        }
        return result;
      } catch (error) {
        const err = toShellAIError(error);
        if (err.code === 'USER_ABORT' || signal.aborted) throw err;
        if (!err.retryable || emitted || attempt >= MAX_RETRIES) throw err;
        const delay = 800 * 2 ** attempt + Math.floor(Math.random() * 250);
        logger.warn(`Retrying model call: ${err.message}`, 'agent', { attempt, delay });
        yield {
          type: 'status',
          message: `${err.message}. Retrying in ${(delay / 1000).toFixed(1)}s…`,
        };
        await sleep(delay, signal);
      }
    }
  }

  /** Resolve, repair and validate a tool call, and check permission. */
  private prepare(call: ToolCallRequest): PreparedCall {
    const { tools } = this.options;
    const name = resolveToolName(
      call.name,
      tools.map(t => t.name)
    );
    const tool = name ? tools.find(t => t.name === name) : undefined;
    if (!tool) {
      return {
        call,
        result: errorResult(
          `Unknown tool "${call.name}". Available tools: ${tools.map(t => t.name).join(', ')}`
        ),
      };
    }
    call.name = tool.name;

    const normalized = normalizeArguments(call.arguments);
    if (!normalized.ok) return { call, tool, result: errorResult(normalized.error) };
    const coerced = coerceArguments(normalized.value, tool.parameters);
    const validation = tool.validate(coerced);
    if (!validation.ok) {
      call.arguments = coerced;
      return {
        call,
        tool,
        result: errorResult(
          `Invalid arguments for ${tool.name}:\n${validation.issues}\nFix the arguments and call the tool again.`
        ),
      };
    }
    call.arguments = validation.value;
    return { call, tool, input: validation.value };
  }

  private async *executeTools(
    calls: ToolCallRequest[],
    signal: AbortSignal,
    failures: Map<string, number>,
    turnId: string,
    task: string
  ): AsyncGenerator<AgentEvent, { messages: ProviderMessage[]; loop?: 'failing' | 'denied' }> {
    const prepared = calls.map(call => this.prepare(call));
    const results = new Map<string, ToolResult>();
    // Calls refused by a rule, a hook or the user: counted apart from calls that failed.
    const denied = new Set<string>();
    const ctx = {
      signal,
      cwd: this.options.cwd?.() ?? process.cwd(),
      turnId: this.options.checkpointTurnId?.() ?? turnId,
      agentId: this.options.agentId,
      vision: this.modelInfo?.capabilities.vision ?? false,
    };

    // Consecutive read-only calls run in parallel; anything else runs alone, in order.
    const batches: PreparedCall[][] = [];
    for (const p of prepared) {
      const parallel = !p.result && (p.tool.kind === 'read' || p.tool.kind === 'meta');
      const last = batches[batches.length - 1];
      if (
        parallel &&
        last &&
        last.every(x => !x.result && (x.tool!.kind === 'read' || x.tool!.kind === 'meta'))
      ) {
        last.push(p);
      } else {
        batches.push([p]);
      }
    }

    for (const batch of batches) {
      if (signal.aborted) throw new UserAbortError();
      const runnable: { call: ToolCallRequest; tool: AgentTool; input: Record<string, unknown> }[] =
        [];

      for (const p of batch) {
        if (p.result) {
          results.set(p.call.id, p.result);
          continue;
        }
        const decision = this.options.permissions.check(p.tool, p.input);
        if (decision.behavior === 'deny') {
          yield { type: 'tool_denied', id: p.call.id, name: p.tool.name, reason: decision.reason };
          results.set(p.call.id, errorResult(`${decision.reason} Do not retry this call.`));
          denied.add(p.call.id);
          continue;
        }
        // PreToolUse hooks can block a call or pre-approve it (never override a deny above),
        // and so can the auto-mode reviewer below.
        let preApproved = false;
        if (this.options.hooks) {
          const pre = await this.options.hooks.run('PreToolUse', {
            tool_name: p.tool.name,
            tool_input: p.input,
          });
          if (pre.block) {
            yield {
              type: 'tool_denied',
              id: p.call.id,
              name: p.tool.name,
              reason: `Blocked by hook: ${pre.block}`,
            };
            results.set(p.call.id, errorResult(`A hook blocked this call: ${pre.block}`));
            denied.add(p.call.id);
            continue;
          }
          preApproved = pre.allow === true;
        }
        const description = describeToolCall(p.tool.name, p.input);
        // Auto mode: a reviewer model may let the call through before anyone is asked.
        let note: string | undefined;
        if (decision.behavior === 'ask' && !preApproved && decision.review) {
          const review = this.options.reviewToolCall;
          if (review) {
            yield { type: 'status', message: `Reviewing: ${description}` };
            const verdict = await review(
              { tool: p.tool, input: p.input, description, task, cwd: ctx.cwd },
              signal
            );
            if (signal.aborted) throw new UserAbortError();
            yield {
              type: 'tool_reviewed',
              id: p.call.id,
              name: p.tool.name,
              allowed: verdict.allow,
              reason: verdict.reason,
            };
            if (verdict.allow) preApproved = true;
            else note = `Auto mode passed this to you: ${verdict.reason}`;
          }
        }
        if (decision.behavior === 'ask' && !preApproved) {
          const response = await this.options.requestApproval({
            toolCallId: p.call.id,
            tool: p.tool,
            input: p.input,
            description,
            suggestedRule: decision.suggestedRule,
            ...(note ? { note } : {}),
          });
          if (signal.aborted) throw new UserAbortError();
          if (response.decision === 'deny') {
            const feedback = response.feedback ? ` The user said: ${response.feedback}` : '';
            yield {
              type: 'tool_denied',
              id: p.call.id,
              name: p.tool.name,
              reason: response.reason ?? 'Denied by user',
            };
            results.set(
              p.call.id,
              errorResult(
                response.modelMessage ??
                  `The user denied this tool call.${feedback} Do not retry it; follow the user's guidance.`
              )
            );
            denied.add(p.call.id);
            continue;
          }
          if (response.decision === 'allow_session') {
            this.options.permissions.allowForSession(response.rule ?? decision.suggestedRule);
          }
        }
        runnable.push({ call: p.call, tool: p.tool, input: p.input });
      }

      for (const r of runnable) {
        yield {
          type: 'tool_start',
          id: r.call.id,
          name: r.tool.name,
          kind: r.tool.kind,
          input: r.input,
        };
      }
      // Tools report live updates through ctx.emit; relay them as events while they run.
      const pending: AgentEvent[] = [];
      let wake: (() => void) | null = null;
      const push = (event: AgentEvent) => {
        pending.push(event);
        wake?.();
      };
      const all = Promise.all(
        runnable.map(async r => {
          const started = Date.now();
          let result: ToolResult;
          try {
            result = await r.tool.run(r.input, {
              ...ctx,
              emit: update =>
                push(
                  update.type === 'output'
                    ? { type: 'tool_output', id: r.call.id, name: r.tool.name, text: update.text }
                    : { type: 'todos', items: update.items }
                ),
            });
          } catch (error) {
            if (signal.aborted) throw new UserAbortError();
            result = errorResult(error instanceof Error ? error.message : String(error));
          }
          return { r, result, durationMs: Date.now() - started };
        })
      );
      let settled = false;
      const finished = all.then(
        () => {
          settled = true;
          wake?.();
        },
        () => {
          settled = true;
          wake?.();
        }
      );
      while (!settled || pending.length > 0) {
        if (pending.length > 0) {
          yield pending.shift()!;
          continue;
        }
        await new Promise<void>(resolve => {
          wake = resolve;
        });
        wake = null;
      }
      await finished;
      const outputs = await all;
      for (const { r, result: raw, durationMs } of outputs) {
        let result = raw;
        if (this.options.hooks) {
          const post = await this.options.hooks.run('PostToolUse', {
            tool_name: r.tool.name,
            tool_input: r.input,
            tool_result: { ok: raw.ok, content: raw.content },
          });
          if (post.feedback) {
            result = { ...raw, content: `${raw.content}\n\n[Hook feedback]\n${post.feedback}` };
          }
        }
        results.set(r.call.id, result);
        logger.info('Tool call', 'agent', {
          turnId,
          ...(this.options.agentId ? { agentId: this.options.agentId } : {}),
          tool: r.tool.name,
          ok: result.ok,
          ms: durationMs,
          error: result.error,
        });
        yield { type: 'tool_end', id: r.call.id, name: r.tool.name, result, durationMs };
      }
    }

    let loop: 'failing' | 'denied' | undefined;
    const messages: ProviderMessage[] = prepared.map(p => {
      const result = results.get(p.call.id) ?? errorResult('Tool did not run');
      if (!result.ok) {
        const kind = denied.has(p.call.id) ? 'denied' : 'failing';
        const signature = `${kind}:${p.call.name}:${JSON.stringify(p.call.arguments)}`;
        const count = (failures.get(signature) ?? 0) + 1;
        failures.set(signature, count);
        if (count >= SAME_FAILURE_LIMIT) loop ??= kind;
      }
      return {
        role: 'tool',
        toolCallId: p.call.id,
        toolName: p.call.name,
        content: result.content,
        ...(result.images?.length ? { images: result.images } : {}),
      };
    });
    return { messages, loop };
  }
}
