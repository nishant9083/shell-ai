import { createReactAgent } from '@langchain/langgraph/prebuilt';
import { AIMessage, BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { DynamicStructuredTool as Tool } from '@langchain/core/tools';

import { AgentCallbacks, ChatMessage } from '../types/index.js';
import { OllamaClient } from '../client/ollama-client.js';
import { ConfigManager } from '../config/config.js';
import { logger } from '../utils/logger.js';

import { describeToolCall, requiresApproval } from './approval.js';
import { trimHistory } from './history.js';

/** Graph steps per turn; each tool round uses two (model + tools). */
const RECURSION_LIMIT = 50;
/** Rough per-tool token cost of the tool schemas sent with every request. */
const TOKENS_PER_TOOL_SCHEMA = 150;
const DENIED_RESULT = JSON.stringify({
  success: false,
  error: 'The user denied this tool call. Do not retry it; ask the user how to proceed.',
});

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || error.message === 'Abort' || /aborted/i.test(error.message);
}

/** Text content of a model message, with any <think> blocks removed. */
function messageText(message: BaseMessage): string {
  const content = message.content;
  const text =
    typeof content === 'string'
      ? content
      : content
          .map(part => (typeof part === 'string' ? part : 'text' in part ? String(part.text) : ''))
          .join('');
  return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

/**
 * Give every unanswered tool call a result, so an interrupted turn leaves a history
 * the model can continue from.
 */
function closeOpenToolCalls(turn: BaseMessage[]): BaseMessage[] {
  const answered = new Set(
    turn.filter((m): m is ToolMessage => m instanceof ToolMessage).map(m => m.tool_call_id)
  );
  const closing: ToolMessage[] = [];
  for (const msg of turn) {
    if (!(msg instanceof AIMessage)) continue;
    for (const call of msg.tool_calls ?? []) {
      if (call.id && !answered.has(call.id)) {
        closing.push(
          new ToolMessage({
            tool_call_id: call.id,
            name: call.name,
            content: JSON.stringify({ success: false, error: 'Cancelled by user' }),
          })
        );
      }
    }
  }
  return closing.length > 0 ? [...turn, ...closing] : turn;
}

export class LangGraphAgent {
  private ollama: OllamaClient;
  private configManager: ConfigManager;
  private graph: any; // Use any type to avoid the complex generic type mismatch
  private tools: Tool[];
  private history: BaseMessage[] = [];
  private cancelController: AbortController | null = null;
  private isProcessing: boolean = false;
  private callbacks: AgentCallbacks | null = null;
  /** Serializes approval prompts: the UI shows one at a time, tools may run in parallel. */
  private approvalQueue: Promise<unknown> = Promise.resolve();

  constructor(ollamaClient: OllamaClient, configManager: ConfigManager, tools: Tool[]) {
    this.ollama = ollamaClient;
    this.configManager = configManager;
    this.tools = tools;
    this.graph = this.createAgentGraph();
  }

  private createAgentGraph() {
    return createReactAgent({
      llm: this.ollama.getLLM(),
      tools: this.tools.map(tool => this.wrapTool(tool)),
      prompt: this.configManager.getConfig().systemPrompt,
    });
  }

  /**
   * Rebuild the graph, e.g. after the model or system prompt changed.
   */
  rebuild(): void {
    this.graph = this.createAgentGraph();
  }

  /**
   * Forget the conversation so far.
   */
  clearHistory(): void {
    this.history = [];
  }

  getHistory(): BaseMessage[] {
    return [...this.history];
  }

  /**
   * Wrap a tool so the agent enforces approval before it runs. The model never sees or
   * controls the approval state.
   */
  private wrapTool(tool: Tool): Tool {
    return new Tool({
      name: tool.name,
      description: tool.description,
      schema: tool.schema as any,
      func: async (input: any, runManager?: any, config?: any) => {
        const args = (input ?? {}) as Record<string, unknown>;
        this.callbacks?.onToolCall(tool.name, args);
        if (requiresApproval(tool.name, args)) {
          const approved = await this.requestApproval(describeToolCall(tool.name, args));
          if (!approved) {
            logger.info(`Tool call denied: ${tool.name}`, 'agent');
            return DENIED_RESULT;
          }
        }
        return tool.func(input, runManager, config);
      },
    });
  }

  private requestApproval(description: string): Promise<boolean> {
    const ask = async (): Promise<boolean> => {
      if (!this.callbacks || this.cancelController?.signal.aborted) return false;
      return this.callbacks.onConfirmation(description);
    };
    const result = this.approvalQueue.then(ask, ask);
    this.approvalQueue = result.catch(() => undefined);
    return result;
  }

  /** Tokens available for conversation history in one request. */
  private historyBudget(): number {
    const config = this.configManager.getConfig();
    const systemTokens = Math.ceil((config.systemPrompt?.length ?? 0) / 4);
    const toolTokens = this.tools.length * TOKENS_PER_TOOL_SCHEMA;
    const outputReserve = Math.min(
      config.maxTokens,
      Math.floor(this.ollama.getContextWindow() / 4)
    );
    return Math.max(
      1024,
      this.ollama.getContextWindow() - systemTokens - toolTokens - outputReserve
    );
  }

  /**
   * Run the agent with a given input
   */
  async run(input: string, callbacks: AgentCallbacks): Promise<void> {
    this.isProcessing = true;
    this.cancelController = new AbortController();
    this.callbacks = callbacks;

    const userMessage = new HumanMessage({ content: input });
    const turn: BaseMessage[] = [userMessage];
    const budget = this.historyBudget();
    const seen = new Set<BaseMessage>();

    try {
      const stream = await this.graph.stream(
        { messages: trimHistory([...this.history, userMessage], budget) },
        {
          streamMode: 'updates',
          recursionLimit: RECURSION_LIMIT,
          signal: this.cancelController.signal,
        }
      );

      for await (const chunk of stream) {
        for (const update of Object.values(chunk)) {
          const messages: BaseMessage[] = (update as { messages?: BaseMessage[] })?.messages ?? [];
          for (const message of messages) {
            if (seen.has(message) || message === userMessage) continue;
            seen.add(message);
            turn.push(message);
            this.emit(message, callbacks);
          }
        }
      }
    } catch (error) {
      if (isAbortError(error)) return;
      logger.error('Agent run failed', 'agent', error);
      throw error;
    } finally {
      this.history = trimHistory([...this.history, ...closeOpenToolCalls(turn)], budget);
      this.isProcessing = false;
      this.cancelController = null;
      this.callbacks = null;
    }
  }

  private emit(message: BaseMessage, callbacks: AgentCallbacks): void {
    if (message instanceof AIMessage) {
      const text = messageText(message);
      if (text !== '') {
        const msg: ChatMessage = {
          role: 'assistant',
          content: text,
          timestamp: new Date(),
          display: true,
        };
        callbacks.onResponse(msg);
      }
      const calls = message.tool_calls ?? [];
      callbacks.onThinking(
        calls.length > 0
          ? `Calling ${calls.map(c => c.name).join(', ')}`
          : 'Processing your request...'
      );
      return;
    }

    if (message instanceof ToolMessage) {
      let status = false;
      try {
        status = JSON.parse(message.content as string).success === true;
      } catch {
        status = false;
      }
      const msg: ChatMessage = {
        role: 'tool',
        content: '',
        toolCall: {
          tool: message.name || '',
          status,
          result: message.content,
        },
        timestamp: new Date(),
        display: true,
      };
      callbacks.onResponse(msg);
      callbacks.onThinking('Processing your request...');
    }
  }

  /**
   * Cancel the current operation
   */
  cancel(): void {
    if (this.cancelController && this.isProcessing) {
      this.cancelController.abort();
    }
  }

  /**
   * Check if the agent is currently processing
   */
  isCurrentlyProcessing(): boolean {
    return this.isProcessing;
  }
}
