import {
  Agent,
  AgentCallbacks,
  AgentEvent,
  AgentTool,
  ConfigManager,
  EnvironmentInfo,
  FactStore,
  PermissionEngine,
  PromptProfile,
  Provider,
  Session,
  SessionMeta,
  SessionStore,
  buildSystemPrompt,
  createProvider,
  discoverInstructions,
  formatFacts,
  fromLangChainTool,
  getEnvironmentInfo,
  getFactStore,
  loadSystemPromptOverride,
  logger,
  selectProfile,
  toolRegistry,
  withTurnContext,
} from '@shell-ai/core';

interface AgentAdapterProps {
  configManager: ConfigManager;
  /** Resume this session id (or prefix), or `latest` for the most recent one. */
  resume?: string;
  /** Extra text appended to the system prompt. */
  appendSystemPrompt?: string;
  sessionStore?: SessionStore;
  factStore?: FactStore;
}

export interface UsageSnapshot {
  contextUsed: number;
  contextWindow: number;
  tokensPerSecond?: number;
}

/**
 * Runs the core Agent with prompts, memory and sessions wired in, and translates its
 * event stream into the callbacks the current UI understands. The Phase 4 UI consumes
 * AgentEvents directly and replaces the callback bridge.
 */
export class AgentAdapter {
  private configManager: ConfigManager;
  private provider: Provider;
  private agent: Agent;
  private sessions: SessionStore;
  private session: Session;
  private facts: FactStore;
  private env: EnvironmentInfo;
  private systemPrompt = '';
  private profile: PromptProfile = 'standard';
  private appendSystemPrompt?: string;
  private controller: AbortController | null = null;
  private callbacks: AgentCallbacks | null = null;
  private lastUsage: UsageSnapshot | null = null;
  private resumedMessages = 0;

  constructor(props: AgentAdapterProps) {
    this.configManager = props.configManager;
    this.appendSystemPrompt = props.appendSystemPrompt;
    const config = this.configManager.getConfig();
    this.provider = createProvider(config);
    this.sessions = props.sessionStore ?? new SessionStore();
    this.facts = props.factStore ?? getFactStore();
    this.env = getEnvironmentInfo();

    this.agent = new Agent({
      provider: this.provider,
      model: config.currentModel,
      tools: this.getEnabledTools(),
      permissions: new PermissionEngine(config.permissions),
      systemPrompt: () => this.systemPrompt,
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      think: config.think ?? true,
      prepareUserMessage: input => withTurnContext(input, formatFacts(this.facts.relevant(input))),
      onTurnComplete: messages => this.session.append(messages),
      onHistoryReplaced: history => this.session.reset(history),
      requestApproval: async request => {
        const approved = (await this.callbacks?.onConfirmation(request.description)) ?? false;
        return approved ? { decision: 'allow_once' } : { decision: 'deny' };
      },
    });

    this.session = this.openSession(props.resume, config.currentModel);
  }

  private openSession(resume: string | undefined, model: string): Session {
    if (resume) {
      const id = resume === 'latest' ? this.sessions.latest()?.id : resume;
      const loaded = id ? this.sessions.load(id) : undefined;
      if (loaded) {
        this.agent.loadHistory(loaded.messages);
        this.resumedMessages = loaded.messages.length;
        logger.info(`Resumed session ${loaded.session.id}`, 'session', {
          messages: loaded.messages.length,
        });
        return loaded.session;
      }
      logger.warn(`No session found for "${resume}"; starting a new one`, 'session');
    }
    return this.sessions.create(model);
  }

  private getEnabledTools(): AgentTool[] {
    const config = this.configManager.getConfig();
    return toolRegistry
      .list()
      .filter(tool => config.enabledTools.includes(tool.name) || tool.name.startsWith('mcp-'))
      .map(tool => fromLangChainTool(tool));
  }

  /** Rebuild the system prompt (cheap; the result is identical unless something changed). */
  private async refreshPrompt(): Promise<void> {
    const info = await this.agent.getModelInfo().catch(() => undefined);
    this.profile = info ? selectProfile(info, this.agent.getContextWindow()) : 'standard';
    let customBase = this.configManager.getConfig().systemPrompt;
    try {
      customBase ||= loadSystemPromptOverride() ?? '';
    } catch (error) {
      logger.warn('Ignoring SHELL_AI_SYSTEM_MD', 'prompt', error);
    }
    this.systemPrompt = buildSystemPrompt({
      profile: this.profile,
      tools: this.agent.getTools(),
      env: this.env,
      mode: this.agent.permissions.getMode(),
      instructions: discoverInstructions(this.env.cwd),
      customBase,
      append: this.appendSystemPrompt,
    });
  }

  /** Re-read tools from the registry (e.g. after MCP servers connect). */
  refreshTools(): void {
    this.agent.setTools(this.getEnabledTools());
  }

  getAgent(): Agent {
    return this.agent;
  }

  getFacts(): FactStore {
    return this.facts;
  }

  getSessionId(): string {
    return this.session.id;
  }

  /** Number of messages restored when this session was resumed (0 for a new session). */
  getResumedMessageCount(): number {
    return this.resumedMessages;
  }

  getProfile(): PromptProfile {
    return this.profile;
  }

  async getSystemPrompt(): Promise<string> {
    await this.refreshPrompt();
    return this.systemPrompt;
  }

  getLastUsage(): UsageSnapshot | null {
    return this.lastUsage;
  }

  listSessions(): SessionMeta[] {
    return this.sessions.list();
  }

  /** Switch to a saved session. Returns its metadata, or undefined if not found. */
  resumeSession(id: string): SessionMeta | undefined {
    const loaded = this.sessions.load(id);
    if (!loaded) return undefined;
    this.agent.loadHistory(loaded.messages);
    this.session = loaded.session;
    this.lastUsage = null;
    return loaded.session.meta;
  }

  async listModelNames(): Promise<string[]> {
    return (await this.provider.listModels()).map(m => m.name);
  }

  async setModel(model: string): Promise<void> {
    this.agent.setModel(model);
    this.session.setModel(model);
    this.lastUsage = null;
    await this.agent.getModelInfo().catch(error => {
      logger.warn(`Could not read model info for ${model}`, 'agent-adapter', error);
    });
  }

  /** Forget the conversation and start a new session. */
  clearHistory(): void {
    this.agent.clearHistory();
    this.session = this.sessions.create(this.agent.getModel());
    this.env = getEnvironmentInfo();
    this.lastUsage = null;
  }

  cancel(): void {
    this.controller?.abort();
  }

  isProcessing(): boolean {
    return this.agent.isRunning();
  }

  /** Summarize older turns now. Returns a message describing the result. */
  async compact(focus?: string): Promise<string> {
    const before = this.agent.estimateHistoryTokens();
    this.controller = new AbortController();
    try {
      const iterator = this.agent.compact(this.controller.signal, focus);
      let step = await iterator.next();
      while (!step.done) step = await iterator.next();
      if (!step.value) return 'Nothing to compact yet: the conversation is still short.';
      return `Compacted the conversation: ~${before} → ~${this.agent.estimateHistoryTokens()} tokens.`;
    } finally {
      this.controller = null;
    }
  }

  async processUserInput(input: string, callbacks: AgentCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.controller = new AbortController();
    try {
      callbacks.onThinking('Analyzing your request...');
      await this.refreshPrompt();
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
      case 'compaction':
        callbacks.onResponse({
          role: 'system',
          content:
            event.method === 'summary'
              ? `Summarized earlier conversation to free up context (~${event.beforeTokens} → ~${event.afterTokens} tokens).`
              : `Removed old tool outputs to free up context (~${event.beforeTokens} → ~${event.afterTokens} tokens).`,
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
