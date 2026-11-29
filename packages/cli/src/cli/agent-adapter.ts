import * as path from 'path';

import {
  Agent,
  CoreToolServices,
  PermissionMode,
  ProviderMessage,
  agentCommandEnv,
  createCoreTools,
  createSessionTempDir,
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
  private coreTools: AgentTool[];
  private services: CoreToolServices;
  private tempDir: string;

  constructor(props: AgentAdapterProps) {
    this.configManager = props.configManager;
    this.appendSystemPrompt = props.appendSystemPrompt;
    const config = this.configManager.getConfig();
    this.provider = createProvider(config);
    this.sessions = props.sessionStore ?? new SessionStore();
    this.facts = props.factStore ?? getFactStore();

    // Resolve the session first: its id names the scratch directory and checkpoint file.
    const opened = this.resolveSession(props.resume, config.currentModel);
    this.session = opened.session;
    this.tempDir = createSessionTempDir(this.session.id);
    this.env = getEnvironmentInfo(process.cwd(), { tempDir: this.tempDir });
    const core = createCoreTools({
      shells: this.env.shells ?? [],
      env: agentCommandEnv(this.tempDir),
      checkpointFile: path.join(this.sessions.dir, `${this.session.id}.checkpoints.json`),
    });
    this.coreTools = core.tools;
    this.services = core.services;

    this.agent = new Agent({
      provider: this.provider,
      model: config.currentModel,
      tools: this.getEnabledTools(),
      permissions: new PermissionEngine({ ...config.permissions, trustedDirs: [this.tempDir] }),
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

    if (opened.messages.length > 0) {
      this.agent.loadHistory(opened.messages);
      this.resumedMessages = opened.messages.length;
    }
  }

  private resolveSession(
    resume: string | undefined,
    model: string
  ): { session: Session; messages: ProviderMessage[] } {
    if (resume) {
      const id = resume === 'latest' ? this.sessions.latest()?.id : resume;
      const loaded = id ? this.sessions.load(id) : undefined;
      if (loaded) {
        logger.info(`Resumed session ${loaded.session.id}`, 'session', {
          messages: loaded.messages.length,
        });
        return loaded;
      }
      logger.warn(`No session found for "${resume}"; starting a new one`, 'session');
    }
    return { session: this.sessions.create(model), messages: [] };
  }

  /** Built-in tools plus memory, web search and MCP tools, filtered by enabledTools. */
  private getEnabledTools(): AgentTool[] {
    const enabled = new Set(this.configManager.getConfig().enabledTools);
    const legacy = toolRegistry
      .list()
      .filter(tool => enabled.has(tool.name) || tool.name.startsWith('mcp-'))
      .map(tool => fromLangChainTool(tool));
    return [...this.coreTools.filter(t => enabled.has(t.name)), ...legacy];
  }

  getTempDir(): string {
    return this.tempDir;
  }

  getEnvironment(): EnvironmentInfo {
    return this.env;
  }

  /** Background jobs started by the agent. */
  listJobs(): { id: string; command: string; running: boolean; exitCode: number | null }[] {
    return this.services.shells.listJobs().map(j => ({
      id: j.id,
      command: j.command,
      running: j.exitCode === null,
      exitCode: j.exitCode,
    }));
  }

  /** Stop background jobs (call on exit). */
  shutdown(): Promise<void> {
    return this.services.shells.killAll();
  }

  getMode(): PermissionMode {
    return this.agent.permissions.getMode();
  }

  setMode(mode: PermissionMode): void {
    this.agent.permissions.setMode(mode);
  }

  /**
   * Undo the last turn's file changes and remove that turn from the conversation.
   * Returns a description of what was restored.
   */
  undo(): string {
    const result = this.services.checkpoints.undoLast();
    const input = this.agent.rewindLastTurn();
    if (!result && input === undefined) return 'Nothing to undo.';
    const parts: string[] = [];
    if (result) {
      if (result.restored.length) parts.push(`Restored: ${result.restored.join(', ')}`);
      if (result.deleted.length)
        parts.push(`Deleted (created by the agent): ${result.deleted.join(', ')}`);
      if (result.failed.length) {
        parts.push(
          `Could not restore: ${result.failed.map(f => `${f.path} (${f.error})`).join(', ')}`
        );
      }
    } else {
      parts.push('No file changes to restore (changes made by shell commands are not tracked).');
    }
    if (input !== undefined) parts.push('Removed the last turn from the conversation.');
    return parts.join('\n');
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

  /** Forget the conversation and start a new session (the scratch directory is kept). */
  clearHistory(): void {
    this.agent.clearHistory();
    this.session = this.sessions.create(this.agent.getModel());
    this.env = getEnvironmentInfo(process.cwd(), { tempDir: this.tempDir });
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
      case 'tool_output': {
        const last = event.text.trim().split(/\r?\n/).pop();
        if (last) callbacks.onThinking(`${event.name}: ${last.slice(0, 80)}`);
        break;
      }
      case 'todos':
        callbacks.onResponse({
          role: 'system',
          content: `Plan:\n${event.items
            .map(
              i =>
                `${i.status === 'completed' ? '[x]' : i.status === 'in_progress' ? '[~]' : '[ ]'} ${i.content}`
            )
            .join('\n')}`,
          timestamp: new Date(),
          display: true,
        });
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
