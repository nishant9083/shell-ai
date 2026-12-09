import * as path from 'path';

import {
  Agent,
  AppConfig,
  CoreToolServices,
  SemanticIndex,
  createSemanticSearchTool,
  projectDataDir,
  createRepoMapTool,
  projectRoot,
  repoMapSection,
  HookRunner,
  createSkillTool,
  SubagentManager,
  createAgentTools,
  notificationTurn,
  environmentSection,
  instructionsSection,
  loadHooks,
  loadSkills,
  loadSubagents,
  skillsPromptSection,
  trustProjectHooks,
  ModelInfo,
  PermissionMode,
  DEFAULT_PERMISSION_MODE,
  ToolCallReviewer,
  createAutoReviewer,
  ProviderMessage,
  agentCommandEnv,
  createCoreTools,
  createSessionTempDir,
  ApprovalRequest,
  ApprovalResponse,
  AgentEvent,
  AgentTool,
  ConfigManager,
  EnvironmentInfo,
  FactStore,
  MCPManager,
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
  getEnvironmentInfo,
  getFactStore,
  loadSystemPromptOverride,
  logger,
  selectProfile,
  toolRegistry,
  toolRules,
  withTurnContext,
} from '@shell-ai/core';

/** Tools that are enabled whenever `task` is. */
const SUBAGENT_FOLLOW_UP_TOOLS = new Set(['message_agent', 'stop_agent']);

/** Tools left out for small models (compact prompt profile). */
const COMPACT_SKIP = new Set([
  'stop_agent',
  'wikipedia_search',
  'memory_list',
  'memory_delete',
  'multi_edit',
  'repo_map',
  'shell_kill',
]);

interface AgentAdapterProps {
  configManager: ConfigManager;
  /** Resume this session id (or prefix), or `latest` for the most recent one. */
  resume?: string;
  /** Extra text appended to the system prompt. */
  appendSystemPrompt?: string;
  sessionStore?: SessionStore;
  factStore?: FactStore;
  /** MCP servers whose tools the agent can use. */
  mcpManager?: MCPManager;
}

export interface UsageSnapshot {
  contextUsed: number;
  contextWindow: number;
  tokensPerSecond?: number;
}

/**
 * Runs the core Agent with prompts, memory, sessions, tools and the scratch directory
 * wired in. The TUI and headless mode both drive it.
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
  /** Decides tool approvals; denies by default (headless). The TUI replaces it. */
  private approvalHandler: (request: ApprovalRequest) => Promise<ApprovalResponse> = async (
    request: ApprovalRequest
  ) => ({
    decision: 'deny',
    reason: `needs approval, which is not available in non-interactive mode (allow it with --allowed-tools "${request.suggestedRule}" or --mode)`,
    modelMessage:
      'This tool call needs approval, and nobody can approve it in non-interactive mode. Do not retry it. Finish what you can without it, then tell the user what you could not do and why.',
  });
  private lastUsage: UsageSnapshot | null = null;
  private resumedMessages = 0;
  private coreTools: AgentTool[];
  private services: CoreToolServices;
  private tempDir: string;
  private mcpManager?: MCPManager;
  private hooks: HookRunner;
  private reviewer: ToolCallReviewer;
  private subagents: SubagentManager;
  private currentTurnId?: string;
  /** The mode to return to when plan mode is turned off. */
  private modeBeforePlan: PermissionMode = DEFAULT_PERMISSION_MODE;
  private unwatchConfig?: () => void;
  private configListeners = new Set<(changed: (keyof AppConfig)[], config: AppConfig) => void>();

  constructor(props: AgentAdapterProps) {
    this.configManager = props.configManager;
    this.appendSystemPrompt = props.appendSystemPrompt;
    const config = this.configManager.getConfig();
    this.provider = createProvider(config, {
      visionModels: () => this.configManager.getConfig().visionModels,
    });
    this.sessions = props.sessionStore ?? new SessionStore();
    this.facts = props.factStore ?? getFactStore();
    this.mcpManager = props.mcpManager;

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
    this.services = core.services;
    const permissions = new PermissionEngine({
      ...config.permissions,
      trustedDirs: [this.tempDir],
      projectDir: projectRoot(this.env.cwd),
    });
    const fastModel = () => this.configManager.getConfig().models?.fast || this.agent.getModel();
    // Auto mode's reviewer runs on the fast model when there is one.
    this.reviewer = createAutoReviewer({ provider: this.provider, model: fastModel });

    // Extension tools: subagents (task, message_agent, stop_agent) and on-demand skills.
    this.subagents = new SubagentManager({
      provider: this.provider,
      model: fastModel,
      tools: () => this.agent.getTools(),
      permissions,
      requestApproval: request => this.approvalHandler(request),
      reviewToolCall: (request, signal) => this.reviewer(request, signal),
      hooks: { run: (event, payload) => this.hooks.run(event, payload) },
      files: core.services.files,
      currentTurnId: () => this.currentTurnId,
      context: () =>
        [environmentSection(this.env), instructionsSection(discoverInstructions(this.env.cwd))]
          .filter(Boolean)
          .join('\n\n'),
      toolGuide: tools => toolRules(tools, this.env, this.profile),
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      subagents: () => loadSubagents(this.env.cwd),
    });
    this.coreTools = [
      ...core.tools,
      ...createAgentTools(this.subagents, () => loadSubagents(this.env.cwd)),
      createSkillTool(() => loadSkills(this.env.cwd)),
      createRepoMapTool(() => projectRoot(this.env.cwd)),
    ];
    // Semantic search needs an embedding model; offer it only when one is configured.
    const embedModel = config.models?.embed;
    if (embedModel) {
      let index: SemanticIndex | undefined;
      this.coreTools.push(
        createSemanticSearchTool(
          () =>
            (index ??= new SemanticIndex({
              root: projectRoot(this.env.cwd),
              provider: this.provider,
              model: embedModel,
              file: path.join(projectDataDir(this.env.cwd), 'semantic-index.json'),
            }))
        )
      );
    }

    this.hooks = new HookRunner({
      hooks: loadHooks(config.hooks, process.cwd()),
      shell: this.env.shells?.[0],
      cwd: process.cwd(),
      sessionId: this.session.id,
      env: agentCommandEnv(this.tempDir),
    });

    this.agent = new Agent({
      provider: this.provider,
      model: config.currentModel,
      tools: [],
      permissions,
      systemPrompt: () => this.systemPrompt,
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      think: config.think ?? true,
      compactionModel: config.models?.fast,
      hooks: this.hooks,
      prepareUserMessage: input => this.prepareMessage(input),
      onTurnStart: turnId => {
        this.currentTurnId = turnId;
        this.services.checkpoints.begin(turnId);
      },
      // Replies from background subagents reach the main agent mid-turn.
      takeMessages: () => this.subagents.takeNotifications(),
      onTurnComplete: messages => this.session.append(messages),
      onHistoryReplaced: history => this.session.reset(history),
      requestApproval: request => this.approvalHandler(request),
      reviewToolCall: (request, signal) => this.reviewer(request, signal),
    });
    this.agent.setTools(this.getEnabledTools());

    // Apply edits to the config file without a restart.
    this.unwatchConfig = this.configManager.watch((changed, next) =>
      this.applyConfigChange(changed, next)
    );

    // Servers can add or remove tools at runtime (MCP list_changed).
    this.mcpManager?.onChange(() => this.refreshTools());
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
    const legacy = toolRegistry.list().filter(tool => enabled.has(tool.name));
    const mcp = this.mcpManager?.getAgentTools() ?? [];
    // The skill tool only appears when there are skills to load.
    const hasSkills = loadSkills(this.env.cwd).length > 0;
    // Small models do better with fewer tools: drop rarely needed ones on the compact profile.
    const compactSkip = this.profile === 'compact' ? COMPACT_SKIP : new Set<string>();
    const core = this.coreTools.filter(
      t =>
        (enabled.has(t.name) ||
          t.name === 'semantic_search' ||
          // message_agent and stop_agent come with task.
          (SUBAGENT_FOLLOW_UP_TOOLS.has(t.name) && enabled.has('task'))) &&
        (t.name !== 'skill' || hasSkills) &&
        !compactSkip.has(t.name)
    );
    return [...core, ...legacy.filter(t => !compactSkip.has(t.name)), ...mcp];
  }

  /** Attach relevant memories, and note files that changed outside the agent's control. */
  private prepareMessage(input: string): string {
    let message = withTurnContext(input, formatFacts(this.facts.relevant(input)));
    const changed = this.services.files.changedSinceRead();
    if (changed.length) {
      const list = changed.map(f => `- ${f}`).join('\n');
      message +=
        '\n\n<system-reminder>\nThese files changed since you last read them (edited by the user or another program). ' +
        `Read them again before relying on or editing their content:\n${list}\n</system-reminder>`;
    }
    return message;
  }

  /** Repository map for the prompt, sized for the model (computed once per session). */
  private repoMapSection(): string | undefined {
    const settings = this.configManager.getConfig().repoMap;
    if (settings?.enabled === false) return undefined;
    const byProfile = { compact: 500, standard: 1200, full: 2500 }[this.profile];
    const budget = Math.min(
      settings?.maxTokens ?? byProfile,
      Math.floor(this.agent.getContextWindow() * 0.1)
    );
    try {
      return repoMapSection(projectRoot(this.env.cwd), budget);
    } catch (error) {
      logger.warn('Could not build the repository map', 'repo-map', error);
      return undefined;
    }
  }

  /** Record that the model has seen a file (it was attached with @), so it may edit it. */
  markFileRead(file: string): void {
    this.services.files.record(file);
  }

  getHooks(): HookRunner {
    return this.hooks;
  }

  /** Reload hooks after editing the config or trusting the project's hooks file. */
  reloadHooks(): void {
    this.hooks.setHooks(loadHooks(this.configManager.getConfig().hooks, process.cwd()));
  }

  /** Trust the project's .shell-ai/hooks.json (current content) and load it. */
  trustHooks(): boolean {
    const trusted = trustProjectHooks(process.cwd());
    if (trusted) this.reloadHooks();
    return trusted;
  }

  /** Set who answers approval requests (the interactive UI). */
  setApprovalHandler(handler: (request: ApprovalRequest) => Promise<ApprovalResponse>): void {
    this.approvalHandler = handler;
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

  /** Stop background jobs and subagents (call on exit). */
  shutdown(): Promise<void> {
    this.unwatchConfig?.();
    this.subagents.stopAll('agent');
    return this.services.shells.killAll();
  }

  /** Subagents of this session: list, stop, and be told when they change. */
  getSubagents(): SubagentManager {
    return this.subagents;
  }

  /**
   * Replies from background subagents that arrived while the main agent was idle, as the
   * input for a turn that hands them to it; undefined when there are none.
   */
  takeNotificationTurn(): string | undefined {
    const notes = this.subagents.takeNotifications();
    if (notes.length === 0) return undefined;
    return notificationTurn(notes);
  }

  /** Be told about config changes (e.g. the TUI updates its theme). */
  onConfigChange(listener: (changed: (keyof AppConfig)[], config: AppConfig) => void): () => void {
    this.configListeners.add(listener);
    return () => this.configListeners.delete(listener);
  }

  private applyConfigChange(changed: (keyof AppConfig)[], next: AppConfig): void {
    const has = (k: keyof AppConfig) => changed.includes(k);
    if (has('temperature') || has('maxTokens') || has('contextWindow') || has('think')) {
      this.applySettings({
        temperature: next.temperature,
        maxTokens: next.maxTokens,
        contextWindow: next.contextWindow,
        think: next.think ?? true,
      });
    }
    if (has('permissions')) {
      this.agent.permissions.setRules({
        allow: next.permissions?.allow,
        deny: next.permissions?.deny,
      });
      if (next.permissions?.mode) this.agent.permissions.setMode(next.permissions.mode);
    }
    if (has('hooks')) this.reloadHooks();
    // Look the model up again so a changed visionModels list applies from the next request.
    if (has('visionModels')) this.agent.setModel(this.agent.getModel());
    if (has('enabledTools')) this.refreshTools();
    if (has('currentModel') && next.currentModel && next.currentModel !== this.agent.getModel()) {
      void this.setModel(next.currentModel);
    }
    this.configListeners.forEach(l => l(changed, next));
  }

  getMode(): PermissionMode {
    return this.agent.permissions.getMode();
  }

  setMode(mode: PermissionMode): void {
    const current = this.agent.permissions.getMode();
    if (mode === 'plan' && current !== 'plan') this.modeBeforePlan = current;
    this.agent.permissions.setMode(mode);
  }

  /** The mode that was on before plan mode, to return to when it is turned off. */
  getModeBeforePlan(): PermissionMode {
    return this.modeBeforePlan;
  }

  /**
   * Return to the state just before the last user message: restore every file changed
   * since then, by the agent or its subagents, and remove that turn from the conversation.
   * Returns a description of what was restored.
   */
  async undo(): Promise<string> {
    // Each user turn has one checkpoint, so they are undone together. With no turn left
    // (e.g. after /new), restore nothing: the checkpoint would belong to another conversation.
    const input = this.agent.rewindLastTurn();
    if (input === undefined) return 'Nothing to undo.';
    const parts: string[] = [];
    // A background subagent would keep editing on top of the restored files: stop it first.
    const stopped = this.subagents.stopAll('agent');
    if (stopped.length) {
      await this.subagents.waitForBackground();
      parts.push(`Stopped ${stopped.join(', ')}.`);
    }
    const result = this.services.checkpoints.undoLast();
    if (result && (result.restored.length || result.deleted.length || result.failed.length)) {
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
    parts.push('Removed the last turn from the conversation.');
    return parts.join('\n');
  }

  /** Rebuild the system prompt (cheap; the result is identical unless something changed). */
  private async refreshPrompt(): Promise<void> {
    const info = await this.agent.getModelInfo().catch(() => undefined);
    const profile = info ? selectProfile(info, this.agent.getContextWindow()) : 'standard';
    if (profile !== this.profile) {
      this.profile = profile;
      this.refreshTools();
    }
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
      extraSections: [this.repoMapSection(), skillsPromptSection(loadSkills(this.env.cwd))],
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

  /** Capabilities and context length of a model (for the model picker and /doctor). */
  getModelDetails(model: string): Promise<ModelInfo> {
    return this.provider.getModelInfo(model);
  }

  getProvider(): Provider {
    return this.provider;
  }

  /** Apply settings that can change without a restart. */
  applySettings(settings: {
    temperature?: number;
    maxTokens?: number;
    contextWindow?: number;
    think?: boolean;
  }): void {
    this.agent.updateOptions(settings);
  }

  /** Text of the agent's most recent answer, if any. */
  lastAnswer(): string | undefined {
    const last = [...this.agent.getHistory()]
      .reverse()
      .find(m => m.role === 'assistant' && m.content.trim());
    return last?.content;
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

  /** Stream one turn's events. Builds the system prompt first. */
  async *run(input: string, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    this.controller = new AbortController();
    const onAbort = () => this.controller?.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await this.refreshPrompt();
      for await (const event of this.agent.run(input, this.controller.signal)) {
        if (event.type === 'context') {
          this.lastUsage = {
            contextUsed: event.used,
            contextWindow: event.limit,
            tokensPerSecond: this.lastUsage?.tokensPerSecond,
          };
        } else if (event.type === 'usage' && this.lastUsage) {
          this.lastUsage = { ...this.lastUsage, tokensPerSecond: event.usage.tokensPerSecond };
        }
        yield event;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.controller = null;
    }
  }

  /** Run a command the user typed after "!" (it is not sent to the model). */
  async runUserCommand(
    command: string,
    signal: AbortSignal,
    onOutput: (text: string) => void
  ): Promise<{ exitCode: number | null; output: string; durationMs: number; timedOut: boolean }> {
    const shell = this.services.shells.getShell();
    if (!shell) throw new Error('No shell available');
    return this.services.shells.run(shell, command, {
      cwd: process.cwd(),
      timeoutMs: 10 * 60_000,
      signal,
      onOutput,
    });
  }
}
