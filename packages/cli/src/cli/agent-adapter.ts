import {
  Agent,
  AgentCallbacks,
  AgentEvent,
  AgentTool,
  ConfigManager,
  PermissionEngine,
  Provider,
  createProvider,
  fromLangChainTool,
  logger,
  toolRegistry,
} from '@shell-ai/core';

interface AgentAdapterProps {
  configManager: ConfigManager;
}

export interface UsageSnapshot {
  contextUsed: number;
  contextWindow: number;
  tokensPerSecond?: number;
}

/**
 * Runs the core Agent and translates its event stream into the callbacks the current
 * UI understands. The Phase 4 UI revamp consumes AgentEvents directly and replaces this.
 */
export class AgentAdapter {
  private configManager: ConfigManager;
  private provider: Provider;
  private agent: Agent;
  private controller: AbortController | null = null;
  private callbacks: AgentCallbacks | null = null;
  private lastUsage: UsageSnapshot | null = null;

  constructor(props: AgentAdapterProps) {
    this.configManager = props.configManager;
    const config = this.configManager.getConfig();
    this.provider = createProvider(config);
    this.agent = new Agent({
      provider: this.provider,
      model: config.currentModel,
      tools: this.getEnabledTools(),
      permissions: new PermissionEngine(config.permissions),
      systemPrompt: () => this.configManager.getConfig().systemPrompt,
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      think: config.think ?? true,
      requestApproval: async request => {
        const approved = (await this.callbacks?.onConfirmation(request.description)) ?? false;
        return approved ? { decision: 'allow_once' } : { decision: 'deny' };
      },
    });
  }

  private getEnabledTools(): AgentTool[] {
    const config = this.configManager.getConfig();
    return toolRegistry
      .list()
      .filter(tool => config.enabledTools.includes(tool.name) || tool.name.startsWith('mcp-'))
      .map(tool => fromLangChainTool(tool));
  }

  /** Re-read tools from the registry (e.g. after MCP servers connect). */
  refreshTools(): void {
    this.agent.setTools(this.getEnabledTools());
  }

  getAgent(): Agent {
    return this.agent;
  }

  getLastUsage(): UsageSnapshot | null {
    return this.lastUsage;
  }

  async listModelNames(): Promise<string[]> {
    return (await this.provider.listModels()).map(m => m.name);
  }

  async setModel(model: string): Promise<void> {
    this.agent.setModel(model);
    this.lastUsage = null;
    await this.agent.getModelInfo().catch(error => {
      logger.warn(`Could not read model info for ${model}`, 'agent-adapter', error);
    });
  }

  clearHistory(): void {
    this.agent.clearHistory();
    this.lastUsage = null;
  }

  cancel(): void {
    this.controller?.abort();
  }

  isProcessing(): boolean {
    return this.agent.isRunning();
  }

  async processUserInput(input: string, callbacks: AgentCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.controller = new AbortController();
    try {
      callbacks.onThinking('Analyzing your request...');
      for await (const event of this.agent.run(input, this.controller.signal)) {
        this.handleEvent(event, callbacks);
      }
    } catch (error) {
      callbacks.onError(error instanceof Error ? error.message : 'Unknown error');
    } finally {
      this.callbacks = null;
      this.controller = null;
    }
  }

  private handleEvent(event: AgentEvent, callbacks: AgentCallbacks): void {
    switch (event.type) {
      case 'thinking_delta':
        callbacks.onThinking('Thinking...');
        break;
      case 'text_delta':
        callbacks.onThinking('Writing...');
        break;
      case 'assistant_message':
        callbacks.onResponse({
          role: 'assistant',
          content: event.text,
          timestamp: new Date(),
          display: true,
        });
        break;
      case 'tool_start':
        callbacks.onToolCall(event.name, event.input);
        callbacks.onThinking(`Running ${event.name}...`);
        break;
      case 'tool_end':
        callbacks.onResponse({
          role: 'tool',
          content: '',
          toolCall: { tool: event.name, status: event.result.ok, result: event.result.content },
          timestamp: new Date(),
          display: true,
        });
        callbacks.onThinking('Processing results...');
        break;
      case 'tool_denied':
        callbacks.onResponse({
          role: 'tool',
          content: '',
          toolCall: { tool: event.name, status: false, result: event.reason },
          timestamp: new Date(),
          display: true,
        });
        break;
      case 'usage':
        this.lastUsage = {
          contextUsed: event.contextUsed,
          contextWindow: event.contextWindow,
          tokensPerSecond: event.usage.tokensPerSecond,
        };
        break;
      case 'status':
        callbacks.onThinking(event.message);
        break;
      case 'error':
        callbacks.onError(event.error.toDisplayString());
        break;
      default:
        break;
    }
  }
}
