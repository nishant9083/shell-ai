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
  logger,
  projectDataDir,
  readJsonFile,
  walk,
  writeFileAtomic,
} from '@shell-ai/core';

import type { AgentAdapter } from '../cli/agent-adapter.js';

import { COMMANDS, CommandContext, addProjectNote, runCommand } from './commands.js';
import { EditorState, EMPTY_EDITOR, History, applyKey } from './editor.js';
import { Key } from './keys.js';
import { Action, AppState, ApprovalView, initialState, reducer } from './store.js';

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

export interface ViewState extends AppState {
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
const MODE_CYCLE: PermissionMode[] = ['default', 'acceptEdits', 'plan'];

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
}

export class TuiController {
  private state: ViewState;
  private listeners = new Set<() => void>();
  private history: History;
  private historyFile: string;
  private ctx: CommandContext;
  private pendingApproval: ((response: ApprovalResponse) => void) | null = null;
  private turnAbort: AbortController | null = null;
  private streamBuffer = { text: '', thinking: '' };
  private flushTimer: NodeJS.Timeout | null = null;
  private exitArmedUntil = 0;
  private hintTimer: NodeJS.Timeout | null = null;
  private fileIndex: string[] | null = null;
  private modelCache: string[] | null = null;

  constructor(private options: ControllerOptions) {
    const { adapter } = options;
    this.ctx = { adapter, configManager: options.configManager, mcpManager: options.mcpManager };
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
    };
    adapter.setApprovalHandler(request => this.requestApproval(request));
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
    tone: 'info' | 'success' | 'warn' | 'error' = 'info',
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

  private toggle(setting: 'thinking' | 'verbose'): void {
    if (setting === 'thinking') {
      const showThinking = !this.state.showThinking;
      this.set({ showThinking });
      this.showHint(showThinking ? 'Showing model thinking' : 'Hiding model thinking');
    } else {
      const verbose = !this.state.verbose;
      this.set({ verbose });
      this.showHint(verbose ? 'Showing full tool output' : 'Showing compact tool output');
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

    const argMatch = before.match(/^\/(model|resume|mode)\s+(\S*)$/);
    if (/^\/\S*$/.test(before)) {
      const query = before.slice(1);
      items = COMMANDS.map(c => ({ c, score: fuzzyScore(query, c.name) }))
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
      if (cmd === 'mode') {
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

  private async process(input: string): Promise<void> {
    if (input.startsWith('/')) {
      this.dispatch({ type: 'user', text: input });
      const result = await runCommand(input, this.ctx);
      switch (result.kind) {
        case 'text':
          this.notice(result.text, result.tone ?? 'info', result.markdown);
          break;
        case 'prompt':
          await this.runAgent(result.prompt);
          break;
        case 'clear':
          this.options.adapter.clearHistory();
          this.options.onClearScreen?.();
          this.dispatch({ type: 'clear-transcript' });
          this.set({ epoch: this.state.epoch + 1, sessionId: this.options.adapter.getSessionId() });
          break;
        case 'exit':
          this.exit();
          return;
        case 'mode':
          this.set({ mode: result.mode });
          this.notice(result.text, 'success');
          break;
        case 'model':
          this.set({ model: result.model, usage: undefined });
          this.notice(result.text, 'success');
          break;
        case 'toggle':
          this.toggle(result.setting);
          break;
      }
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
    if (next === undefined) return;
    this.dispatch({ type: 'queue', queued: rest });
    void this.process(next);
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

  private requestApproval(request: ApprovalRequest): Promise<ApprovalResponse> {
    this.flushStream();
    return new Promise(resolve => {
      this.pendingApproval = resolve;
      this.set({ approvalChoice: 0, approvalFeedback: undefined });
      this.dispatch({ type: 'approval', approval: this.buildApprovalView(request) });
    });
  }

  answerApproval(response: ApprovalResponse): void {
    const resolve = this.pendingApproval;
    this.pendingApproval = null;
    this.set({ approvalFeedback: undefined, approvalChoice: 0 });
    this.dispatch({ type: 'approval', approval: undefined });
    resolve?.(response);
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
