import * as fs from 'fs';
import * as path from 'path';

import {
  AgentEvent,
  ApprovalRequest,
  ApprovalResponse,
  ConfigManager,
  MCPManager,
  PERMISSION_MODES,
  PermissionMode,
  applyEdits,
  discoverInstructions,
  projectHooksStatus,
  logger,
  projectDataDir,
  readJsonFile,
  walk,
  writeFileAtomic,
} from '@shell-ai/core';

import type { AgentAdapter } from '../cli/agent-adapter.js';

import {
  COMMANDS,
  CONFIG_KEYS,
  CommandContext,
  CommandSpec,
  dynamicCommands,
  CommandResult,
  PickerKind,
  SessionStats,
  THEMES,
  addProjectNote,
  emptyStats,
  findCommand,
  formatConfigValue,
  runCommand,
} from './commands.js';
import { EditorState, EMPTY_EDITOR, History, applyKey } from './editor.js';
import { Key } from './keys.js';
import {
  Action,
  AppState,
  ApprovalView,
  agentMessageNotice,
  initialState,
  reducer,
} from './store.js';

export interface Completion {
  /** Text inserted in place of the token being completed. */
  value: string;
  label: string;
  description?: string;
}

export interface CompletionState {
  items: Completion[];
  selected: number;
  /** Range of the editor value the completion replaces. */
  from: number;
  to: number;
}

export interface PickerItem {
  value: string;
  label: string;
  description?: string;
  badges?: string[];
  current?: boolean;
}

export interface PickerState {
  title: string;
  items: PickerItem[];
  selected: number;
  filter: EditorState;
  hint?: string;
  onSelect: (item: PickerItem) => void | Promise<void>;
}

export type LogLevelFilter = 'all' | 'info' | 'warn' | 'error';

export interface ViewState extends AppState {
  picker?: PickerState;
  screen?: 'logs';
  logFilter: LogLevelFilter;
  /** Lines scrolled up from the newest log entry. */
  logScroll: number;
  themeName: string;
  editor: EditorState;
  completion?: CompletionState;
  /** Selected option in the approval dialog, and feedback text when "tell the agent" is chosen. */
  approvalChoice: number;
  approvalFeedback?: EditorState;
  /** Increments when the screen is cleared, to remount the scrollback. */
  epoch: number;
}

const STREAM_FLUSH_MS = 33;
const MAX_ATTACH_CHARS = 40_000;
const MAX_FILE_INDEX = 5000;
/** Shift+Tab cycles these; bypass is only chosen on purpose (/mode or --mode). */
const MODE_CYCLE: PermissionMode[] = ['auto', 'manual', 'plan'];

/** Subsequence match score (higher is better), or -1 for no match. */
export function fuzzyScore(query: string, text: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (t.startsWith(q)) return 1000 - t.length;
  const idx = t.indexOf(q);
  if (idx !== -1) return 500 - idx - t.length / 10;
  let ti = 0;
  let score = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found === -1) return -1;
    score += found === ti ? 3 : 1;
    ti = found + 1;
  }
  return score - t.length / 20;
}

/** Expand `@path` references into attached file blocks. Returns the prompt and attached paths. */
export function expandFileReferences(
  input: string,
  cwd: string
): { prompt: string; attached: string[] } {
  const attached: string[] = [];
  const blocks: string[] = [];
  for (const match of input.matchAll(/(^|\s)@([^\s]+)/g)) {
    const ref = match[2].replace(/[.,;:!?)]+$/, '');
    const abs = path.resolve(cwd, ref);
    try {
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        const entries = fs.readdirSync(abs).slice(0, 200);
        blocks.push(`<directory path="${abs}">\n${entries.join('\n')}\n</directory>`);
      } else {
        let text = fs.readFileSync(abs, 'utf8');
        const truncated = text.length > MAX_ATTACH_CHARS;
        if (truncated) text = text.slice(0, MAX_ATTACH_CHARS);
        blocks.push(
          `<file path="${abs}"${truncated ? ' truncated="true"' : ''}>\n${text}\n</file>`
        );
      }
      attached.push(abs);
    } catch {
      // Not a file; leave the text as typed.
    }
  }
  return { prompt: blocks.length ? `${input}\n\n${blocks.join('\n\n')}` : input, attached };
}

export interface ControllerOptions {
  adapter: AgentAdapter;
  configManager: ConfigManager;
  mcpManager: MCPManager;
  /** Called when the user quits. */
  onExit: () => void;
  /** Called to clear the terminal (e.g. /clear). */
  onClearScreen?: () => void;
  historyFile?: string;
  /** Initial theme (overrides the config). */
  theme?: string;
}

export class TuiController {
  private state: ViewState;
  private listeners = new Set<() => void>();
  private history: History;
  private historyFile: string;
  private ctx: CommandContext;
  private pendingApproval: ((response: ApprovalResponse) => void) | null = null;
  private approvalQueue: {
    request: ApprovalRequest;
    resolve: (response: ApprovalResponse) => void;
  }[] = [];
  private turnAbort: AbortController | null = null;
  private streamBuffer = { text: '', thinking: '' };
  private flushTimer: NodeJS.Timeout | null = null;
  private exitArmedUntil = 0;
  private hintTimer: NodeJS.Timeout | null = null;
  private fileIndex: string[] | null = null;
  private modelCache: string[] | null = null;
  private dynamicCache: { at: number; specs: CommandSpec[] } | null = null;
  private stats: SessionStats = emptyStats();

  constructor(private options: ControllerOptions) {
    const { adapter } = options;
    this.ctx = {
      adapter,
      configManager: options.configManager,
      mcpManager: options.mcpManager,
      stats: () => ({ ...this.stats }),
    };
    this.historyFile =
      options.historyFile ?? path.join(projectDataDir(process.cwd()), 'history.json');
    this.history = new History(readJsonFile<string[]>(this.historyFile, []));
    this.state = {
      ...initialState({
        model: adapter.getAgent().getModel(),
        mode: adapter.getMode(),
        sessionId: adapter.getSessionId(),
        branch: adapter.getEnvironment().gitBranch,
      }),
      editor: EMPTY_EDITOR,
      approvalChoice: 0,
      epoch: 0,
      logFilter: 'all',
      logScroll: 0,
      themeName: options.theme ?? options.configManager.getConfig().theme ?? 'dark',
    };
    adapter.setApprovalHandler(request => this.requestApproval(request));
    // Edits to the config file apply live; reflect the visible ones.
    adapter.onConfigChange?.((changed, next) => {
      const patch: Partial<ViewState> = {};
      if (changed.includes('theme') && next.theme) patch.themeName = next.theme;
      if (changed.includes('currentModel')) patch.model = next.currentModel;
      if (changed.includes('permissions')) patch.mode = adapter.getMode();
      this.set(patch);
      if (patch.themeName) this.redraw();
      this.notice(`Reloaded settings from the config file (${changed.join(', ')}).`, 'info');
    });

    // Subagents: show the running one, and hand background replies to an idle main agent.
    adapter.getSubagents?.().onChange(() => {
      const running = adapter.getSubagents().running();
      const agentStatus = running?.background
        ? `${running.id}: ${running.activity ?? running.description}`
        : undefined;
      if (agentStatus !== this.state.agentStatus)
        this.dispatch({ type: 'agent-status', agentStatus });
      this.wakeForSubagents();
    });

    // A resumed session shows its earlier conversation.
    const resumed = adapter.getResumedMessageCount();
    if (resumed > 0) {
      this.dispatch({ type: 'load-history', messages: adapter.getAgent().getHistory() });
      this.notice(`Resumed session ${adapter.getSessionId()} (${resumed} messages).`, 'success');
    }
  }

  /** One-time checks shown after the UI starts: weak model setup, missing AGENTS.md. */
  async startupChecks(): Promise<void> {
    try {
      const agent = this.options.adapter.getAgent();
      const info = await agent.getModelInfo();
      this.set({ contextWindow: agent.getContextWindow() });
      if (!info.capabilities.tools) {
        this.notice(
          `${info.name} has no native tool calling, so Shell AI uses a text protocol. A tool-capable model (for example qwen3) gives better results; switch with /model.`,
          'warn'
        );
      }
    } catch (error) {
      this.dispatch({
        type: 'error',
        message: (error as Error).message,
        hint: 'Run /doctor to check your setup.',
      });
    }
    const untrusted =
      this.options.mcpManager.getConnections?.().filter(c => c.status === 'untrusted') ?? [];
    if (untrusted.length) {
      this.notice(
        `This project configures MCP servers that are not trusted yet: ${untrusted.map(c => c.serverName).join(', ')}. Review them in .mcp.json, then run /mcp trust.`,
        'warn'
      );
    }
    const hooks = projectHooksStatus();
    if (hooks.exists && !hooks.trusted) {
      this.notice(
        'This project has hooks in .shell-ai/hooks.json that are not trusted, so they do not run. Review the file, then run /hooks trust.',
        'warn'
      );
    }
    if (discoverInstructions().filter(f => f.scope === 'project').length === 0) {
      this.notice('Run /init so the agent learns how to build and test this project.', 'tip');
    }
  }

  // ── store ──────────────────────────────────────────────────────────────

  getState = (): ViewState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<ViewState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(l => l());
  }

  dispatch = (action: Action): void => {
    this.state = { ...this.state, ...reducer(this.state, action) };
    this.listeners.forEach(l => l());
  };

  private notice(
    text: string,
    tone: 'info' | 'success' | 'warn' | 'error' | 'tip' = 'info',
    markdown = false
  ): void {
    this.dispatch({ type: 'notice', text, tone, markdown });
  }

  private showHint(hint: string, ms = 2000): void {
    if (this.hintTimer) clearTimeout(this.hintTimer);
    this.set({ hint });
    this.hintTimer = setTimeout(() => this.set({ hint: undefined }), ms);
  }

  // ── keys ───────────────────────────────────────────────────────────────

  handleKeys(keys: Key[]): void {
    for (const key of keys) this.handleKey(key);
  }

  handleKey(key: Key): void {
    // Ctrl+C: interrupt, clear, then exit on a second press. A stray Ctrl+Shift+C
    // (terminal copy on Linux) therefore never quits on its own (issue #2).
    if (key.name === 'ctrl' && key.text === 'c') return this.onCtrlC();
    if (this.state.approval) return this.handleApprovalKey(key);
    if (this.state.screen === 'logs') return this.handleLogKey(key);
    if (this.state.picker) return this.handlePickerKey(key);

    if (key.name === 'shift-tab') return this.cycleMode();
    if (key.name === 'ctrl' && key.text === 't') return this.toggle('thinking');
    if (key.name === 'ctrl' && key.text === 'o') return this.toggle('verbose');
    if (key.name === 'ctrl' && key.text === 'l') return this.redraw();
    if (key.name === 'ctrl' && key.text === 'd' && !this.state.editor.value) return this.exit();

    if (key.name === 'escape') {
      if (this.state.completion) return this.set({ completion: undefined });
      if (this.state.busy) return this.interrupt();
      if (this.state.editor.value) {
        if (this.state.hint === 'Press Esc again to clear') {
          this.set({ editor: EMPTY_EDITOR, hint: undefined });
        } else {
          this.showHint('Press Esc again to clear');
        }
      }
      return;
    }

    const completion = this.state.completion;
    if (completion && completion.items.length > 0) {
      if (key.name === 'up' || (key.name === 'ctrl' && key.text === 'p')) {
        return this.set({
          completion: {
            ...completion,
            selected: (completion.selected - 1 + completion.items.length) % completion.items.length,
          },
        });
      }
      if (key.name === 'down' || (key.name === 'ctrl' && key.text === 'n')) {
        return this.set({
          completion: {
            ...completion,
            selected: (completion.selected + 1) % completion.items.length,
          },
        });
      }
      if (key.name === 'tab' || key.name === 'return') {
        const accepted = this.acceptCompletion();
        // Enter on a complete slash command runs it straight away.
        if (
          key.name === 'return' &&
          accepted &&
          /^\/\S+\s?$/.test(this.state.editor.value) &&
          !this.commandTakesArgs(accepted)
        ) {
          return this.submit();
        }
        return;
      }
    }

    const { state: editor, action } = applyKey(this.state.editor, key);
    switch (action) {
      case 'submit':
        return this.submit();
      case 'history-prev': {
        const prev = this.history.prev(this.state.editor.value);
        if (prev !== undefined)
          this.set({ editor: { value: prev, cursor: prev.length }, completion: undefined });
        return;
      }
      case 'history-next': {
        const next = this.history.next();
        if (next !== undefined)
          this.set({ editor: { value: next, cursor: next.length }, completion: undefined });
        return;
      }
      default:
        this.set({ editor });
        this.updateCompletion();
    }
  }

  private onCtrlC(): void {
    if (this.state.approval) {
      this.answerApproval({ decision: 'deny' });
      this.interrupt();
      return;
    }
    if (this.state.busy) return this.interrupt();
    if (this.state.editor.value) {
      this.set({ editor: EMPTY_EDITOR, completion: undefined });
      return;
    }
    if (Date.now() < this.exitArmedUntil) return this.exit();
    this.exitArmedUntil = Date.now() + 2000;
    this.showHint('Press Ctrl+C again to exit');
  }

  /** Clear the terminal and print the transcript again (Ctrl+L). */
  redraw(): void {
    this.options.onClearScreen?.();
    this.set({ epoch: this.state.epoch + 1 });
  }

  exit(): void {
    this.interrupt();
    this.options.onExit();
  }

  /**
   * Toggle a display setting and reprint the transcript with it, so earlier tool output
   * and thinking expand or collapse too (printed scrollback cannot change in place).
   */
  private toggle(setting: 'thinking' | 'verbose'): void {
    if (setting === 'thinking') {
      const showThinking = !this.state.showThinking;
      this.set({ showThinking });
      this.redraw();
      this.showHint(
        showThinking ? 'Showing model thinking (Ctrl+T to hide)' : 'Hiding model thinking'
      );
    } else {
      const verbose = !this.state.verbose;
      this.set({ verbose });
      this.redraw();
      this.showHint(
        verbose ? 'Showing full tool output (Ctrl+O to collapse)' : 'Showing compact tool output'
      );
    }
  }

  // ── pickers ────────────────────────────────────────────────────────────

  openPicker(picker: Omit<PickerState, 'selected' | 'filter'>): void {
    const current = Math.max(
      0,
      picker.items.findIndex(i => i.current)
    );
    this.set({
      picker: { ...picker, selected: current, filter: EMPTY_EDITOR },
      completion: undefined,
    });
  }

  /** Items matching the picker's filter text. */
  pickerItems(): PickerItem[] {
    const picker = this.state.picker;
    if (!picker) return [];
    const query = picker.filter.value.trim();
    if (!query) return picker.items;
    return picker.items
      .map(item => ({
        item,
        score: Math.max(
          fuzzyScore(query, item.label),
          fuzzyScore(query, item.description ?? '') - 100
        ),
      }))
      .filter(x => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map(x => x.item);
  }

  private handlePickerKey(key: Key): void {
    const picker = this.state.picker!;
    const items = this.pickerItems();
    if (key.name === 'escape') return this.set({ picker: undefined });
    if (key.name === 'up') {
      return this.set({
        picker: {
          ...picker,
          selected: (picker.selected - 1 + items.length) % Math.max(1, items.length),
        },
      });
    }
    if (key.name === 'down' || key.name === 'tab') {
      return this.set({
        picker: { ...picker, selected: (picker.selected + 1) % Math.max(1, items.length) },
      });
    }
    if (key.name === 'return') {
      const item = items[picker.selected];
      this.set({ picker: undefined });
      if (item)
        void Promise.resolve(picker.onSelect(item)).catch(error =>
          this.notice((error as Error).message, 'error')
        );
      return;
    }
    const { state } = applyKey(picker.filter, key);
    this.set({ picker: { ...picker, filter: state, selected: 0 } });
  }

  private async openNamedPicker(kind: PickerKind): Promise<void> {
    const { adapter, configManager } = this.options;
    switch (kind) {
      case 'mode':
        return this.openPicker({
          title: 'Permission mode',
          items: [
            {
              value: 'auto',
              label: 'auto',
              description:
                'Edits run; a reviewer model approves routine commands and asks about risky ones',
            },
            { value: 'manual', label: 'manual', description: 'Ask before edits and commands' },
            { value: 'plan', label: 'plan', description: 'Read-only investigation, then a plan' },
            {
              value: 'bypass',
              label: 'bypass',
              description: 'Never ask (destructive commands are still blocked)',
            },
          ].map(i => ({ ...i, current: i.value === adapter.getMode() })),
          onSelect: item =>
            this.applyResult(
              {
                kind: 'mode',
                mode: item.value as PermissionMode,
                text: `Permission mode: ${item.value}`,
              },
              true
            ),
        });
      case 'theme':
        return this.openPicker({
          title: 'Theme',
          items: THEMES.map(t => ({ value: t, label: t, current: t === this.state.themeName })),
          onSelect: async item =>
            this.applyResult(await runCommand(`/theme ${item.value}`, this.ctx)),
        });
      case 'session': {
        const sessions = adapter.listSessions();
        if (sessions.length === 0) return this.notice('No saved sessions for this project yet.');
        return this.openPicker({
          title: 'Resume a session',
          items: sessions.slice(0, 50).map(s => ({
            value: s.id,
            label: s.title,
            description: `${s.updatedAt.slice(0, 16).replace('T', ' ')} · ${s.messageCount} msgs · ${s.model}`,
            current: s.id === adapter.getSessionId(),
          })),
          onSelect: async item =>
            this.applyResult(await runCommand(`/resume ${item.value}`, this.ctx)),
        });
      }
      case 'config': {
        const config = configManager.getConfig();
        return this.openPicker({
          title: 'Settings (Enter to edit)',
          items: Object.entries(CONFIG_KEYS).map(([key, spec]) => ({
            value: key,
            label: key,
            description: `${formatConfigValue(config, key)} · ${spec.describe}`,
          })),
          onSelect: item => {
            const value = `/config ${item.value} `;
            this.set({ editor: { value, cursor: value.length } });
            this.showHint(`Type the new value for ${item.value} and press Enter`, 4000);
          },
        });
      }
      case 'model': {
        this.set({ busy: true, status: 'Loading models…', turnStartedAt: Date.now() });
        let names: string[] = [];
        try {
          names = await adapter.listModelNames();
        } catch (error) {
          this.set({ busy: false, status: undefined });
          return this.notice(`Could not list models: ${(error as Error).message}`, 'error');
        }
        // Capabilities make the choice easier; fetch them in parallel, best-effort.
        const details = await Promise.all(
          names.map(n => adapter.getModelDetails(n).catch(() => undefined))
        );
        this.set({ busy: false, status: undefined, turnStartedAt: undefined });
        const current = adapter.getAgent().getModel();
        return this.openPicker({
          title: 'Model',
          items: names.map((name, i) => {
            const info = details[i];
            const badges = info
              ? [
                  info.capabilities.tools ? 'tools' : 'no tools',
                  info.capabilities.thinking ? 'thinking' : '',
                  info.capabilities.vision ? 'vision' : '',
                  info.contextLength ? `${Math.round(info.contextLength / 1024)}k ctx` : '',
                ].filter(Boolean)
              : [];
            return {
              value: name,
              label: name,
              description: info?.parameterSize,
              badges,
              current: name === current,
            };
          }),
          onSelect: async item =>
            this.applyResult(await runCommand(`/model ${item.value}`, this.ctx)),
        });
      }
    }
  }

  // ── log screen ─────────────────────────────────────────────────────────

  private handleLogKey(key: Key): void {
    const filters: LogLevelFilter[] = ['all', 'info', 'warn', 'error'];
    if (key.name === 'escape' || (key.name === 'char' && key.text === 'q')) {
      return this.set({ screen: undefined, logScroll: 0 });
    }
    if (key.name === 'up') return this.set({ logScroll: this.state.logScroll + 1 });
    if (key.name === 'down') return this.set({ logScroll: Math.max(0, this.state.logScroll - 1) });
    if (key.name === 'pageup') return this.set({ logScroll: this.state.logScroll + 10 });
    if (key.name === 'pagedown')
      return this.set({ logScroll: Math.max(0, this.state.logScroll - 10) });
    if (key.name === 'end') return this.set({ logScroll: 0 });
    if (key.name === 'char' && key.text && '1234'.includes(key.text)) {
      return this.set({ logFilter: filters[Number(key.text) - 1], logScroll: 0 });
    }
    if (key.name === 'char' && key.text === 'c') {
      logger.clear();
      return this.set({ logScroll: 0 });
    }
  }

  cycleMode(): void {
    const current = this.options.adapter.getMode();
    const index = MODE_CYCLE.indexOf(current);
    const next = MODE_CYCLE[(index + 1) % MODE_CYCLE.length];
    this.options.adapter.setMode(next);
    this.set({ mode: next });
  }

  // ── completions ────────────────────────────────────────────────────────

  /** Custom and MCP prompt commands, re-read at most every few seconds. */
  private dynamicCommandsCached(): CommandSpec[] {
    if (!this.dynamicCache || Date.now() - this.dynamicCache.at > 3000) {
      try {
        this.dynamicCache = { at: Date.now(), specs: dynamicCommands(this.options.mcpManager) };
      } catch {
        this.dynamicCache = { at: Date.now(), specs: [] };
      }
    }
    return this.dynamicCache.specs;
  }

  private commandTakesArgs(value: string): boolean {
    const name = value.replace(/^\//, '').trim();
    const spec = COMMANDS.find(c => c.name === name);
    return !!spec?.args?.startsWith('<');
  }

  private getFileIndex(): string[] {
    if (!this.fileIndex) {
      this.fileIndex = [];
      try {
        for (const entry of walk(process.cwd(), { includeDirs: true, maxFiles: MAX_FILE_INDEX })) {
          this.fileIndex.push(entry.isDir ? `${entry.rel}/` : entry.rel);
          if (this.fileIndex.length >= MAX_FILE_INDEX) break;
        }
      } catch (error) {
        logger.debug('File index failed', 'tui', error);
      }
    }
    return this.fileIndex;
  }

  private updateCompletion(): void {
    const { value, cursor } = this.state.editor;
    const before = value.slice(0, cursor);
    let items: Completion[] = [];
    let from = 0;

    const argMatch = before.match(/^\/(model|resume|mode|theme|config)\s+(\S*)$/);
    if (/^\/\S*$/.test(before)) {
      const query = before.slice(1);
      items = [...COMMANDS, ...this.dynamicCommandsCached()]
        .map(c => ({ c, score: fuzzyScore(query, c.name) }))
        .filter(x => x.score >= 0)
        .sort((a, b) => b.score - a.score)
        .map(({ c }) => ({
          value: `/${c.name}${c.args ? ' ' : ''}`,
          label: `/${c.name}${c.args ? ` ${c.args}` : ''}`,
          description: c.description,
        }));
      from = 0;
    } else if (argMatch) {
      const [, cmd, query] = argMatch;
      from = cursor - query.length;
      let options: Completion[] = [];
      if (cmd === 'theme') {
        options = THEMES.map(t => ({ value: t, label: t }));
      } else if (cmd === 'config') {
        options = Object.entries(CONFIG_KEYS).map(([k, s]) => ({
          value: `${k} `,
          label: k,
          description: s.describe,
        }));
      } else if (cmd === 'mode') {
        options = PERMISSION_MODES.map(m => ({ value: m, label: m }));
      } else if (cmd === 'resume') {
        options = this.options.adapter
          .listSessions()
          .slice(0, 30)
          .map(s => ({ value: s.id, label: s.id, description: s.title }));
      } else if (cmd === 'model') {
        if (!this.modelCache) {
          this.modelCache = [];
          this.options.adapter
            .listModelNames()
            .then(models => {
              this.modelCache = models;
              this.updateCompletion();
            })
            .catch(() => undefined);
        }
        options = this.modelCache.map(m => ({ value: m, label: m }));
      }
      items = options
        .map(o => ({ o, score: fuzzyScore(query, o.value) }))
        .filter(x => x.score >= 0)
        .sort((a, b) => b.score - a.score)
        .map(x => x.o);
    } else {
      const at = before.match(/(?:^|\s)@([^\s]*)$/);
      if (at) {
        const query = at[1];
        from = cursor - query.length;
        items = this.getFileIndex()
          .map(f => ({ f, score: fuzzyScore(query, f) }))
          .filter(x => x.score >= 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 50)
          .map(({ f }) => ({ value: f, label: f }));
      }
    }

    if (items.length === 0) {
      if (this.state.completion) this.set({ completion: undefined });
      return;
    }
    this.set({ completion: { items: items.slice(0, 50), selected: 0, from, to: cursor } });
  }

  /** Insert the selected completion. Returns the inserted value, if any. */
  private acceptCompletion(): string | undefined {
    const completion = this.state.completion;
    if (!completion) return undefined;
    const item = completion.items[completion.selected];
    if (!item) return undefined;
    const { value } = this.state.editor;
    const next = value.slice(0, completion.from) + item.value + value.slice(completion.to);
    const cursor = completion.from + item.value.length;
    this.set({ editor: { value: next, cursor }, completion: undefined });
    if (item.value.endsWith('/')) this.updateCompletion(); // keep browsing into folders
    return item.value;
  }

  // ── turns ──────────────────────────────────────────────────────────────

  /** Submit the editor content (or `text`). While busy, messages are queued. */
  submit(text?: string): void {
    const input = (text ?? this.state.editor.value).trim();
    if (text === undefined) this.set({ editor: EMPTY_EDITOR, completion: undefined });
    if (!input) return;
    this.history.push(input);
    try {
      writeFileAtomic(this.historyFile, JSON.stringify(this.history.all()));
    } catch {
      // history is best-effort
    }

    if (this.state.busy) {
      this.dispatch({ type: 'queue', queued: [...this.state.queued, input] });
      this.showHint('Queued; it will be sent when the agent finishes');
      return;
    }
    void this.process(input);
  }

  /** Apply what a command returned. `applyMode` sets the mode when a picker chose it. */
  private async applyResult(result: CommandResult, applyMode = false): Promise<void> {
    switch (result.kind) {
      case 'text':
        this.notice(result.text, result.tone ?? 'info', result.markdown);
        break;
      case 'prompt': {
        const { prompt, attached } = expandFileReferences(result.prompt, process.cwd());
        for (const file of attached) this.options.adapter.markFileRead(file);
        await this.runAgent(prompt);
        break;
      }
      case 'new':
        // New conversation: fresh agent history, new session, clean screen.
        this.options.adapter.clearHistory();
        this.options.onClearScreen?.();
        this.dispatch({ type: 'clear-transcript' });
        this.stats = emptyStats();
        this.set({ epoch: this.state.epoch + 1, sessionId: this.options.adapter.getSessionId() });
        break;
      case 'clear-screen':
        // Clear the screen only; the conversation (and the agent's memory of it) continues.
        this.options.onClearScreen?.();
        this.dispatch({ type: 'clear-transcript' });
        this.set({ epoch: this.state.epoch + 1 });
        this.showHint('Screen cleared; the conversation continues (/new starts over)', 3000);
        break;
      case 'exit':
        this.exit();
        return;
      case 'mode':
        if (applyMode) this.options.adapter.setMode(result.mode);
        this.set({ mode: result.mode });
        this.notice(result.text, 'success');
        break;
      case 'model':
        this.set({ model: result.model, usage: undefined });
        this.notice(result.text, 'success');
        break;
      case 'theme':
        this.set({ themeName: result.theme });
        this.redraw();
        this.notice(result.text, 'success');
        break;
      case 'resumed':
        this.options.onClearScreen?.();
        this.dispatch({ type: 'clear-transcript' });
        this.dispatch({
          type: 'load-history',
          messages: this.options.adapter.getAgent().getHistory(),
        });
        this.set({
          epoch: this.state.epoch + 1,
          sessionId: this.options.adapter.getSessionId(),
          usage: undefined,
        });
        this.notice(result.text, 'success');
        break;
      case 'toggle':
        this.toggle(result.setting);
        break;
      case 'picker':
        await this.openNamedPicker(result.picker);
        break;
      case 'screen':
        this.set({ screen: result.screen, logScroll: 0 });
        break;
    }
  }

  private async process(input: string): Promise<void> {
    if (input.startsWith('/')) {
      const spec = findCommand(input.slice(1).split(/\s+/)[0] ?? '');
      // Commands that only change the view are not echoed into the transcript.
      const quiet = ['clear', 'new', 'thinking', 'verbose', 'logs'].includes(spec?.name ?? '');
      if (!quiet) this.dispatch({ type: 'user', text: input });
      if (spec?.slow)
        this.set({ busy: true, status: `Running /${spec.name}…`, turnStartedAt: Date.now() });
      let result: CommandResult;
      try {
        result = await runCommand(input, this.ctx);
      } catch (error) {
        result = { kind: 'text', tone: 'error', text: (error as Error).message };
      } finally {
        if (spec?.slow) this.set({ busy: false, status: undefined, turnStartedAt: undefined });
      }
      await this.applyResult(result);
      return this.drainQueue();
    }

    if (input.startsWith('!') && input.slice(1).trim()) {
      this.dispatch({ type: 'user', text: input });
      await this.runUserShell(input.slice(1).trim());
      return this.drainQueue();
    }

    if (input.startsWith('#') && input.slice(1).trim()) {
      this.dispatch({ type: 'user', text: input });
      const result = addProjectNote(input.slice(1).trim());
      this.notice(result.text, result.tone);
      return this.drainQueue();
    }

    this.dispatch({ type: 'user', text: input });
    const { prompt, attached } = expandFileReferences(input, process.cwd());
    for (const file of attached) this.options.adapter.markFileRead(file);
    await this.runAgent(prompt);
    return this.drainQueue();
  }

  private drainQueue(): void {
    const [next, ...rest] = this.state.queued;
    if (next === undefined) return this.wakeForSubagents();
    this.dispatch({ type: 'queue', queued: rest });
    void this.process(next);
  }

  /**
   * A background subagent replied while the main agent is idle: start a turn that hands
   * the reply to it. The user's queued messages go first.
   */
  private wakeForSubagents(): void {
    if (this.state.busy || this.state.queued.length || this.pendingApproval) return;
    const input = this.options.adapter.takeNotificationTurn?.();
    if (!input) return;
    this.notice(agentMessageNotice(input) ?? 'A background subagent replied.', 'info');
    void this.runAgent(input).then(() => this.drainQueue());
  }

  private flushStream = (): void => {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const { text, thinking } = this.streamBuffer;
    this.streamBuffer = { text: '', thinking: '' };
    if (thinking)
      this.dispatch({ type: 'agent', event: { type: 'thinking_delta', text: thinking } });
    if (text) this.dispatch({ type: 'agent', event: { type: 'text_delta', text } });
  };

  private onEvent(event: AgentEvent): void {
    // Batch streamed text so the screen redraws at most ~30 times a second.
    if (event.type === 'text_delta' || event.type === 'thinking_delta') {
      if (event.type === 'text_delta') this.streamBuffer.text += event.text;
      else this.streamBuffer.thinking += event.text;
      if (!this.flushTimer) this.flushTimer = setTimeout(this.flushStream, STREAM_FLUSH_MS);
      return;
    }
    this.flushStream();
    if (event.type === 'usage') {
      this.stats.modelCalls++;
      this.stats.promptTokens += event.usage.promptTokens;
      this.stats.completionTokens += event.usage.completionTokens;
      if (event.usage.tokensPerSecond) {
        this.stats.tpsTotal += event.usage.tokensPerSecond;
        this.stats.tpsSamples++;
      }
    } else if (event.type === 'tool_end') {
      this.stats.toolCalls++;
      if (!event.result.ok) this.stats.toolFailures++;
    } else if (event.type === 'turn_start') {
      this.stats.turns++;
    }
    this.dispatch({ type: 'agent', event });
    if (event.type === 'turn_start') this.set({ model: event.model });
  }

  async runAgent(prompt: string): Promise<void> {
    this.dispatch({ type: 'turn-start' });
    this.turnAbort = new AbortController();
    try {
      for await (const event of this.options.adapter.run(prompt, this.turnAbort.signal)) {
        this.onEvent(event);
      }
    } catch (error) {
      this.flushStream();
      this.dispatch({ type: 'error', message: (error as Error).message });
      this.dispatch({ type: 'agent', event: { type: 'done', reason: 'error' } });
    } finally {
      this.flushStream();
      this.turnAbort = null;
      if (this.state.busy)
        this.dispatch({ type: 'agent', event: { type: 'done', reason: 'complete' } });
    }
  }

  private async runUserShell(command: string): Promise<void> {
    this.dispatch({ type: 'turn-start' });
    const id = `user-shell-${Date.now()}`;
    this.dispatch({
      type: 'agent',
      event: { type: 'tool_start', id, name: 'shell', kind: 'exec', input: { command } },
    });
    this.turnAbort = new AbortController();
    try {
      const result = await this.options.adapter.runUserCommand(
        command,
        this.turnAbort.signal,
        text =>
          this.dispatch({ type: 'agent', event: { type: 'tool_output', id, name: 'shell', text } })
      );
      const ok = !result.timedOut && result.exitCode === 0;
      this.dispatch({
        type: 'agent',
        event: {
          type: 'tool_end',
          id,
          name: 'shell',
          durationMs: result.durationMs,
          result: {
            ok,
            error: ok ? undefined : `exit code ${result.exitCode}`,
            content: `Exit code: ${result.exitCode}\n${result.output}`,
            display: { command, exitCode: result.exitCode },
          },
        },
      });
    } catch (error) {
      this.dispatch({
        type: 'error',
        message: `Could not run command: ${(error as Error).message}`,
      });
    } finally {
      this.turnAbort = null;
      this.dispatch({ type: 'agent', event: { type: 'done', reason: 'complete' } });
    }
  }

  interrupt(): void {
    // Esc answers "no" to every waiting request, not just the one on screen.
    for (const waiting of this.approvalQueue.splice(0)) waiting.resolve({ decision: 'deny' });
    if (this.pendingApproval) this.answerApproval({ decision: 'deny' });
    this.options.adapter.cancel();
    this.turnAbort?.abort();
  }

  // ── approvals ──────────────────────────────────────────────────────────

  private buildApprovalView(request: ApprovalRequest): ApprovalView {
    const view: ApprovalView = {
      toolCallId: request.toolCallId,
      toolName: request.tool.name,
      input: request.input,
      description: request.description,
      suggestedRule: request.suggestedRule,
      note: request.note,
      agent: request.agent,
    };
    const input = request.input as Record<string, any>;
    if (
      typeof input.path === 'string' &&
      ['write_file', 'edit_file', 'multi_edit'].includes(request.tool.name)
    ) {
      const file = path.resolve(process.cwd(), input.path);
      let before = '';
      try {
        before = fs.readFileSync(file, 'utf8');
      } catch {
        before = '';
      }
      let after: string | undefined;
      if (request.tool.name === 'write_file') after = String(input.content ?? '');
      else {
        const edits = request.tool.name === 'edit_file' ? [input] : (input.edits ?? []);
        const applied = applyEdits(before, edits, file);
        if ('text' in applied) after = applied.text;
      }
      if (after !== undefined) view.diff = { path: file, before, after };
    }
    return view;
  }

  /**
   * The main agent and a subagent can ask at the same time: requests wait in line and the
   * dialog shows one at a time.
   */
  private requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    return new Promise(resolve => {
      this.approvalQueue.push({ request, resolve });
      if (!this.pendingApproval) this.showNextApproval();
    });
  }

  private showNextApproval(): void {
    const next = this.approvalQueue.shift();
    if (!next) return;
    this.flushStream();
    this.pendingApproval = next.resolve;
    this.set({ approvalChoice: 0, approvalFeedback: undefined });
    this.dispatch({ type: 'approval', approval: this.buildApprovalView(next.request) });
  }

  answerApproval(response: ApprovalResponse): void {
    const resolve = this.pendingApproval;
    this.pendingApproval = null;
    this.set({ approvalFeedback: undefined, approvalChoice: 0 });
    this.dispatch({ type: 'approval', approval: undefined });
    resolve?.(response);
    this.showNextApproval();
  }

  /** Options shown in the approval dialog. */
  approvalOptions(): { label: string; key: string }[] {
    const rule = this.state.approval?.suggestedRule ?? '';
    return [
      { label: 'Yes', key: 'y' },
      { label: `Yes, and don't ask again this session for ${rule}`, key: 'a' },
      { label: 'No, and tell the agent what to do instead', key: 'n' },
    ];
  }

  private chooseApproval(index: number): void {
    if (index === 0) return this.answerApproval({ decision: 'allow_once' });
    if (index === 1) {
      return this.answerApproval({
        decision: 'allow_session',
        rule: this.state.approval?.suggestedRule,
      });
    }
    this.set({ approvalChoice: 2, approvalFeedback: EMPTY_EDITOR });
  }

  private handleApprovalKey(key: Key): void {
    const feedback = this.state.approvalFeedback;
    if (feedback) {
      if (key.name === 'escape') return this.set({ approvalFeedback: undefined });
      if (key.name === 'return') {
        return this.answerApproval({
          decision: 'deny',
          feedback: feedback.value.trim() || undefined,
        });
      }
      const { state } = applyKey(feedback, key);
      return this.set({ approvalFeedback: state });
    }
    const options = this.approvalOptions();
    if (key.name === 'escape') return this.answerApproval({ decision: 'deny' });
    if (key.name === 'up') {
      return this.set({
        approvalChoice: (this.state.approvalChoice - 1 + options.length) % options.length,
      });
    }
    if (key.name === 'down' || key.name === 'tab') {
      return this.set({ approvalChoice: (this.state.approvalChoice + 1) % options.length });
    }
    if (key.name === 'return') return this.chooseApproval(this.state.approvalChoice);
    if (key.name === 'char') {
      const index = options.findIndex(o => o.key === key.text?.toLowerCase());
      if (index !== -1) return this.chooseApproval(index);
      const digit = Number(key.text);
      if (digit >= 1 && digit <= options.length) return this.chooseApproval(digit - 1);
    }
  }
}
