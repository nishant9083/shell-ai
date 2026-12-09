import * as os from 'os';
import * as path from 'path';

import React from 'react';
import fs from 'fs-extra';
import { render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseKeys } from '../tui/keys.js';
import { applyKey, EMPTY_EDITOR, EditorState, History } from '../tui/editor.js';
import { diffLines } from '../tui/diff.js';
import { summarizeTool, truncateMiddle, visibleStreamText } from '../tui/format.js';
import { initialState, reducer } from '../tui/store.js';
import { TuiController, expandFileReferences, fuzzyScore } from '../tui/controller.js';
import {
  ApprovalDialog,
  PromptBox,
  StatusLine,
  ToolCard,
  LiveRegion,
  planLiveRegion,
  UiContext,
  makeUi,
  Banner,
  TurnSummary,
  contextGauge,
} from '../tui/components.js';
import { resolveGlyphs, resolveTheme, breakpointFor, useUnicode } from '../tui/theme.js';

const type = (state: EditorState, data: string) =>
  parseKeys(data).reduce((s, k) => applyKey(s, k).state, state);

describe('parseKeys', () => {
  it('splits fast typing in one chunk into separate keys (issue #3)', () => {
    expect(parseKeys('hello').map(k => k.text)).toEqual(['h', 'e', 'l', 'l', 'o']);
  });

  it('recognizes Home/End in all common encodings (issue #3)', () => {
    for (const seq of ['\x1b[H', '\x1bOH', '\x1b[1~', '\x1b[7~'])
      expect(parseKeys(seq)[0].name).toBe('home');
    for (const seq of ['\x1b[F', '\x1bOF', '\x1b[4~', '\x1b[8~'])
      expect(parseKeys(seq)[0].name).toBe('end');
  });

  it('parses control keys, word moves, paste and mixed chunks', () => {
    expect(parseKeys('\x03')).toEqual([{ name: 'ctrl', text: 'c' }]);
    expect(parseKeys('\x1b[1;5D')[0].name).toBe('word-left');
    expect(parseKeys('\x1bb')[0].name).toBe('word-left');
    expect(parseKeys('\x1b[Z')[0].name).toBe('shift-tab');
    expect(parseKeys('\x1b[200~line1\r\nline2\x1b[201~')).toEqual([
      { name: 'paste', text: 'line1\nline2' },
    ]);
    expect(parseKeys('ab\x1b[Dc').map(k => k.name)).toEqual(['char', 'char', 'left', 'char']);
    expect(parseKeys('hi\r').map(k => k.name)).toEqual(['char', 'char', 'return']);
  });

  it('treats unbracketed multi-line text as a paste instead of submitting', () => {
    expect(parseKeys('first line\rsecond line')).toEqual([
      { name: 'paste', text: 'first line\nsecond line' },
    ]);
  });

  it('ignores unknown escape sequences', () => {
    expect(parseKeys('\x1b[99;99Xa')).toEqual([{ name: 'char', text: 'a' }]);
  });
});

describe('editor', () => {
  it('inserts at the cursor even with fast typing', () => {
    let s = type(EMPTY_EDITOR, 'helo');
    s = type(s, '\x1b[D'); // left
    s = type(s, 'l');
    expect(s).toMatchObject({ value: 'hello', cursor: 4 });
  });

  it('supports Home/End, Ctrl+A/E, word moves and kill/yank', () => {
    let s = type(EMPTY_EDITOR, 'git commit -m fix');
    s = type(s, '\x1b[H');
    expect(s.cursor).toBe(0);
    s = type(s, '\x1b[F');
    expect(s.cursor).toBe(17);
    s = type(s, '\x17'); // Ctrl+W
    expect(s.value).toBe('git commit -m ');
    s = type(s, '\x19'); // Ctrl+Y
    expect(s.value).toBe('git commit -m fix');
    s = type(s, '\x01'); // Ctrl+A
    s = type(s, '\x1bf'); // Alt+F
    expect(s.cursor).toBe(3);
    s = type(s, '\x0b'); // Ctrl+K
    expect(s.value).toBe('git');
  });

  it('handles multi-line input and vertical movement', () => {
    let s = type(EMPTY_EDITOR, 'one');
    s = type(s, '\n'); // Ctrl+J
    s = type(s, 'two');
    expect(s.value).toBe('one\ntwo');
    const up = applyKey(s, { name: 'up' });
    expect(up.action).toBe('none');
    expect(up.state.cursor).toBe(3);
    expect(applyKey(up.state, { name: 'up' }).action).toBe('history-prev');
  });

  it('continues on a new line after a trailing backslash', () => {
    const s = type(EMPTY_EDITOR, 'first \\');
    const r = applyKey(s, { name: 'return' });
    expect(r.action).toBe('none');
    expect(r.state.value).toBe('first \n');
    expect(applyKey(type(EMPTY_EDITOR, 'go'), { name: 'return' }).action).toBe('submit');
  });

  it('keeps emoji intact when deleting', () => {
    const s = type(EMPTY_EDITOR, 'hi 👋');
    expect(applyKey(s, { name: 'backspace' }).state.value).toBe('hi ');
  });

  it('history walks back and restores the draft', () => {
    const h = new History(['first', 'second']);
    expect(h.prev('draft')).toBe('second');
    expect(h.prev('second')).toBe('first');
    expect(h.prev('first')).toBeUndefined();
    expect(h.next()).toBe('second');
    expect(h.next()).toBe('draft');
  });
});

describe('diff and formatting', () => {
  it('produces hunks with counts and line numbers', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    const after = before.replace('line 10', 'line ten').replace('line 20', 'line 20\nline 21');
    const d = diffLines(before, after);
    expect(d.added).toBe(2);
    expect(d.removed).toBe(1);
    expect(d.hunks.length).toBe(2);
    const changed = d.hunks[0].lines.find(l => l.type === 'add')!;
    expect(changed).toMatchObject({ text: 'line ten', newNo: 10 });
  });

  it('summarizes tools for display', () => {
    expect(summarizeTool('shell', { command: 'npm   test' })).toEqual({
      verb: 'Run',
      target: 'npm test',
    });
    expect(summarizeTool('read_file', { path: path.join(process.cwd(), 'src/a.ts') }).target).toBe(
      path.join('src', 'a.ts')
    );
    expect(summarizeTool('mcp-github-create_issue', { title: 'Bug' }).verb).toBe(
      'MCP github-create_issue'
    );
    expect(summarizeTool('mcp__github__create_issue', { title: 'Bug' })).toEqual({
      verb: 'github › create_issue',
      target: 'Bug',
    });
    expect(summarizeTool('read_file', { path: 'a.ts', offset: 10, limit: 20 }).target).toBe(
      'a.ts (lines 10–29)'
    );
    expect(summarizeTool('glob', { pattern: '**/*.ts', path: 'src' }).target).toBe(
      `**/*.ts in src`
    );
    expect(summarizeTool('grep', { pattern: 'TODO', glob: '*.ts' }).target).toBe('/TODO/ (*.ts)');
    expect(summarizeTool('task', { description: 'find auth code', agent: 'explore' })).toEqual({
      verb: 'Delegate',
      target: 'explore: find auth code',
    });
  });

  it('never colors primary text, so no theme can hide it', async () => {
    const { resolveTheme } = await import('../tui/theme.js');
    for (const name of ['dark', 'light', 'high-contrast'])
      expect(resolveTheme(name, {}).text).toBe('');
  });

  it('truncates paths in the middle and hides streamed tool-call markup', () => {
    expect(truncateMiddle('src/components/deeply/nested/file.tsx', 20)).toMatch(
      /^src.*….*file\.tsx$/
    );
    expect(visibleStreamText('<think>hmm</think>Answer <tool_call>{"name":')).toBe('Answer ');
  });

  it('fuzzy matches and expands @file references', async () => {
    expect(fuzzyScore('hel', 'help')).toBeGreaterThan(fuzzyScore('hel', 'shell'));
    expect(fuzzyScore('xyz', 'help')).toBe(-1);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tui-at-'));
    fs.writeFileSync(path.join(dir, 'notes.md'), 'remember this');
    const { prompt, attached } = expandFileReferences('summarize @notes.md please', dir);
    expect(attached).toEqual([path.join(dir, 'notes.md')]);
    expect(prompt).toContain('<file path="');
    expect(prompt).toContain('remember this');
    await fs.remove(dir);
  });

  it('picks breakpoints by width', () => {
    expect([40, 80, 120, 160].map(breakpointFor)).toEqual(['xs', 'sm', 'md', 'lg']);
  });
});

describe('store reducer', () => {
  const base = () => initialState({ model: 'm', mode: 'auto', sessionId: 's' });

  it('moves finished tools and messages into the transcript', () => {
    let s = reducer(base(), { type: 'turn-start' });
    s = reducer(s, { type: 'agent', event: { type: 'text_delta', text: 'Hel' } });
    expect(s.streaming).toBe('Hel');
    s = reducer(s, { type: 'agent', event: { type: 'assistant_message', text: 'Hello' } });
    expect(s.streaming).toBe('');
    s = reducer(s, {
      type: 'agent',
      event: {
        type: 'tool_start',
        id: 't1',
        name: 'shell',
        kind: 'exec',
        input: { command: 'ls' },
      },
    });
    s = reducer(s, {
      type: 'agent',
      event: { type: 'tool_output', id: 't1', name: 'shell', text: 'a.txt\n' },
    });
    expect(s.running[0].output).toBe('a.txt\n');
    s = reducer(s, {
      type: 'agent',
      event: {
        type: 'tool_end',
        id: 't1',
        name: 'shell',
        durationMs: 5,
        result: { ok: true, content: 'Exit code: 0\na.txt' },
      },
    });
    expect(s.running).toHaveLength(0);
    s = reducer(s, { type: 'agent', event: { type: 'done', reason: 'complete' } });
    expect(s.busy).toBe(false);
    expect(s.items.map(i => i.kind)).toEqual(['banner', 'assistant', 'tool', 'turn-summary']);
  });

  it('marks interrupted tools and notes the interruption', () => {
    let s = reducer(base(), { type: 'turn-start' });
    s = reducer(s, {
      type: 'agent',
      event: { type: 'tool_start', id: 't1', name: 'shell', kind: 'exec', input: {} },
    });
    s = reducer(s, { type: 'agent', event: { type: 'done', reason: 'cancelled' } });
    const tool = s.items.find(i => i.kind === 'tool');
    expect(tool && tool.kind === 'tool' && tool.tool.reason).toBe('cancelled');
    expect(s.items.at(-1)).toMatchObject({ kind: 'notice', text: 'Interrupted' });
  });
});

// ── controller with a scripted adapter ───────────────────────────────────

function fakeAdapter(script: (adapter: any, prompt: string) => AsyncGenerator<any>) {
  let mode = 'auto';
  const adapter: any = {
    approvalHandler: null as any,
    getAgent: () => ({
      getModel: () => 'test-model',
      getContextWindow: () => 8192,
      getHistory: () => [],
      estimateHistoryTokens: () => 0,
      getTools: () => [],
    }),
    getMode: () => mode,
    setMode: (m: string) => (mode = m),
    getModeBeforePlan: () => 'auto',
    getResumedMessageCount: () => 0,
    getModelDetails: async (name: string) => ({
      name,
      contextLength: 32768,
      parameterSize: '8B',
      capabilities: { tools: name !== 'other-model', thinking: true, vision: false },
    }),
    resumeSession: vi.fn(),
    getSessionId: () => 'session-1',
    getEnvironment: () => ({ gitBranch: 'main', shells: [] }),
    setApprovalHandler(fn: any) {
      this.approvalHandler = fn;
    },
    run(prompt: string) {
      return script(adapter, prompt);
    },
    cancel: vi.fn(),
    listSessions: () => [],
    listModelNames: async () => ['test-model', 'other-model'],
    clearHistory: vi.fn(),
    markFileRead: vi.fn(),
    getFacts: () => ({ list: () => [] }),
  };
  return adapter;
}

describe('TuiController', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tui-ctl-'));
  });
  afterEach(async () => {
    await fs.remove(dir);
  });

  const make = (
    script: (adapter: any, prompt: string) => AsyncGenerator<any>,
    onExit = vi.fn()
  ) => {
    const adapter = fakeAdapter(script);
    const controller = new TuiController({
      adapter,
      configManager: { getConfig: () => ({}) } as any,
      mcpManager: { getConnections: () => [] } as any,
      onExit,
      historyFile: path.join(dir, 'history.json'),
    });
    return { controller, adapter, onExit };
  };
  const keys = (c: TuiController, data: string) => c.handleKeys(parseKeys(data));
  const tick = () => new Promise(r => setTimeout(r, 60));

  it('Ctrl+C clears input, then needs a second press to exit (issue #2)', () => {
    const { controller, onExit } = make(async function* () {});
    keys(controller, 'draft');
    keys(controller, '\x03');
    expect(controller.getState().editor.value).toBe('');
    expect(onExit).not.toHaveBeenCalled();
    keys(controller, '\x03');
    expect(controller.getState().hint).toContain('Ctrl+C again');
    expect(onExit).not.toHaveBeenCalled();
    keys(controller, '\x03');
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('streams a turn and queues messages typed meanwhile', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const prompts: string[] = [];
    const { controller } = make(async function* (_a, prompt) {
      prompts.push(prompt);
      yield { type: 'turn_start', turnId: 't', model: 'test-model' };
      yield { type: 'text_delta', text: 'Working' };
      if (prompts.length === 1) await gate;
      yield { type: 'assistant_message', text: `answer to ${prompt}` };
      yield { type: 'done', reason: 'complete' };
    });
    keys(controller, 'first\r');
    await tick();
    expect(controller.getState().busy).toBe(true);
    expect(controller.getState().streaming).toBe('Working');
    keys(controller, 'second\r');
    expect(controller.getState().queued).toEqual(['second']);
    release();
    await tick();
    await tick();
    expect(prompts).toEqual(['first', 'second']);
    const answers = controller.getState().items.filter(i => i.kind === 'assistant');
    expect(answers).toHaveLength(2);
    expect(controller.getState().busy).toBe(false);
  });

  it('shows an approval dialog with a diff and answers with the chosen option', async () => {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'old line\n');
    let decision: any;
    const { controller } = make(async function* (adapter) {
      yield { type: 'turn_start', turnId: 't', model: 'test-model' };
      decision = await adapter.approvalHandler({
        toolCallId: 'c1',
        tool: { name: 'edit_file', kind: 'write' },
        input: { path: file, old_string: 'old line', new_string: 'new line' },
        description: 'Edit a.txt',
        suggestedRule: 'edit_file',
      });
      yield { type: 'done', reason: 'complete' };
    });
    keys(controller, 'change it\r');
    await tick();
    const approval = controller.getState().approval!;
    expect(approval.diff).toMatchObject({ before: 'old line\n', after: 'new line\n' });
    keys(controller, 'a');
    await tick();
    expect(decision).toEqual({ decision: 'allow_session', rule: 'edit_file' });
    expect(controller.getState().approval).toBeUndefined();
  });

  it('lets the user deny with feedback', async () => {
    let decision: any;
    const { controller } = make(async function* (adapter) {
      decision = await adapter.approvalHandler({
        toolCallId: 'c1',
        tool: { name: 'shell', kind: 'exec' },
        input: { command: 'rm -rf build' },
        description: 'Run',
        suggestedRule: 'shell(rm -rf*)',
      });
      yield { type: 'done', reason: 'complete' };
    });
    keys(controller, 'clean\r');
    await tick();
    keys(controller, 'n');
    expect(controller.getState().approvalFeedback).toBeDefined();
    keys(controller, 'use npm run clean\r');
    await tick();
    expect(decision).toEqual({ decision: 'deny', feedback: 'use npm run clean' });
  });

  it('completes slash commands and cycles permission modes', () => {
    const { controller } = make(async function* () {});
    keys(controller, '/he');
    const completion = controller.getState().completion!;
    expect(completion.items[0].value).toBe('/help');
    keys(controller, '\t');
    expect(controller.getState().editor.value).toBe('/help');
    keys(controller, '\x1b[Z');
    expect(controller.getState().mode).toBe('manual');
    keys(controller, '\x1b[Z');
    expect(controller.getState().mode).toBe('plan');
    keys(controller, '\x1b[Z');
    expect(controller.getState().mode).toBe('auto');
  });

  it('Esc interrupts a running turn', async () => {
    const { controller, adapter } = make(async function* () {
      yield { type: 'turn_start', turnId: 't', model: 'test-model' };
      await new Promise(r => setTimeout(r, 200));
      yield { type: 'done', reason: 'cancelled' };
    });
    keys(controller, 'long task\r');
    await tick();
    keys(controller, '\x1b');
    expect(adapter.cancel).toHaveBeenCalled();
  });
});

// ── components at several widths ─────────────────────────────────────────

const theme = resolveTheme('mono', {});
const glyphs = resolveGlyphs(true);

function at(width: number, node: React.ReactNode) {
  const ui = makeUi({
    theme,
    glyphs,
    width,
    cwd: process.cwd(),
    version: '2.0.0',
    reducedMotion: true,
  });
  return render(<UiContext.Provider value={ui}>{node}</UiContext.Provider>).lastFrame() ?? '';
}

describe('components', () => {
  const widths = [50, 80, 160];

  it.each(widths)('status line adapts at %i columns', width => {
    const frame = at(
      width,
      <StatusLine
        model="qwen3.5:9b"
        mode="auto"
        usage={{ contextUsed: 6000, contextWindow: 16384, tokensPerSecond: 32 }}
        branch="main"
        queued={0}
      />
    );
    expect(frame).toContain('qwen3.5:9b');
    expect(frame).toMatch(/ctx (━+─+ )?37%/);
    if (width >= 100) expect(frame).toContain('32 tok/s');
    else expect(frame).not.toContain('tok/s');
    if (width < 60) expect(frame).not.toContain('main');
    for (const line of frame.split('\n')) expect(line.length).toBeLessThanOrEqual(width);
  });

  it.each(widths)('welcome banner fits %i columns', width => {
    const frame = at(width, <Banner model="qwen3.5:9b" mode="plan" branch="main" />);
    expect(frame).toContain('qwen3.5:9b');
    expect(frame).toContain('plan');
    for (const line of frame.split('\n')) expect(line.length).toBeLessThanOrEqual(width);
  });

  it('turn summary reports time, tools and tokens', () => {
    const frame = at(80, <TurnSummary ms={42000} tools={6} tokens={1234} />);
    expect(frame).toContain('42s');
    expect(frame).toContain('6 tool calls');
    expect(frame).toContain('1.2k tokens');
  });

  it('context gauge fills in proportion', () => {
    expect(contextGauge(0)).toEqual({ filled: '', empty: '────────' });
    expect(contextGauge(50)).toEqual({ filled: '━━━━', empty: '────' });
    expect(contextGauge(140).filled).toBe('━━━━━━━━');
  });

  it('status line shows the context size before the first reply', () => {
    expect(at(80, <StatusLine model="m" mode="plan" contextWindow={16384} queued={0} />)).toMatch(
      /plan mode[\s\S]*16k ctx/
    );
  });

  it('uses Unicode on modern Windows and ASCII when asked', () => {
    expect(useUnicode({}, 'win32', '10.0.26300')).toBe(true);
    expect(useUnicode({}, 'win32', '6.1.7601')).toBe(false);
    expect(useUnicode({ SHELL_AI_ASCII: '1' }, 'linux')).toBe(false);
  });

  it.each(widths)('tool card fits %i columns', width => {
    const frame = at(
      width,
      <ToolCard
        verbose={false}
        tool={{
          id: '1',
          name: 'shell',
          input: {
            command: 'npm run test -- --reporter verbose --coverage --watch=false packages/core',
          },
          status: 'ok',
          output: '',
          result: 'Exit code: 0\nTests: 136 passed',
          startedAt: 0,
          durationMs: 2300,
          display: { exitCode: 0 },
        }}
      />
    );
    expect(frame).toContain('Run');
    expect(frame).toContain('Tests: 136 passed');
    for (const line of frame.split('\n')) expect(line.length).toBeLessThanOrEqual(width);
  });

  it('renders an edit as a diff', () => {
    const frame = at(
      80,
      <ToolCard
        verbose={false}
        tool={{
          id: '2',
          name: 'edit_file',
          input: { path: 'src/math.js' },
          status: 'ok',
          output: '',
          startedAt: 0,
          display: { path: 'src/math.js', before: 'return a - b;\n', after: 'return a + b;\n' },
        }}
      />
    );
    expect(frame).toContain('Edit');
    expect(frame).toContain('+1 −1');
    expect(frame).toContain('- return a - b;');
    expect(frame).toContain('+ return a + b;');
  });

  it.each(widths)('Ctrl+O shows full output in a bordered box at %i columns', width => {
    const result = Array.from({ length: 70 }, (_, i) => `line ${i + 1}`).join('\n');
    const tool = {
      id: '4',
      name: 'read_file',
      input: { path: 'src/a.ts' },
      status: 'ok' as const,
      output: '',
      result,
      startedAt: 0,
      display: { lines: 70 },
    };
    const compact = at(width, <ToolCard verbose={false} tool={tool} />);
    expect(compact).toContain('Read(src');
    expect(compact).not.toContain('line 1');

    const frame = at(width, <ToolCard verbose tool={tool} />);
    expect(frame).toContain('╭');
    expect(frame).toContain('╰');
    expect(frame).toContain('│ line 1 ');
    expect(frame).toContain('line 60');
    expect(frame).not.toContain('line 61');
    expect(frame).toContain('10 more lines');
    for (const line of frame.split('\n')) expect(line.length).toBeLessThanOrEqual(width);
  });

  it('shows denied tools with the reason', () => {
    const frame = at(
      80,
      <ToolCard
        verbose={false}
        tool={{
          id: '3',
          name: 'shell',
          input: { command: 'rm -rf /' },
          status: 'denied',
          output: '',
          reason: 'Blocked: destructive',
          startedAt: 0,
        }}
      />
    );
    expect(frame).toContain('Blocked: destructive');
  });

  it('approval dialog lists the options and the command', () => {
    const frame = at(
      80,
      <ApprovalDialog
        approval={{
          toolCallId: 'c',
          toolName: 'shell',
          input: { command: 'npm test', description: 'Run tests' },
          description: '',
          suggestedRule: 'shell(npm test*)',
        }}
        options={[
          { label: 'Yes', key: 'y' },
          { label: "Yes, and don't ask again this session for shell(npm test*)", key: 'a' },
          { label: 'No, and tell the agent what to do instead', key: 'n' },
        ]}
        choice={0}
      />
    );
    expect(frame).toContain('Run this command?');
    expect(frame).toContain('npm test');
    expect(frame).toContain('1. Yes');
    expect(frame).toContain('3. No, and tell the agent');
  });

  it('prompt box shows the cursor position and a placeholder when empty', () => {
    expect(at(60, <PromptBox editor={EMPTY_EDITOR} busy={false} mode="auto" />)).toContain(
      'Ask anything'
    );
    expect(
      at(60, <PromptBox editor={{ value: 'fix bug', cursor: 3 }} busy={false} mode="auto" />)
    ).toContain('fix bug');
  });
});

describe('live region height budget', () => {
  it('never plans more lines than allowed', () => {
    for (const maxHeight of [0, 1, 2, 3, 5, 8, 13, 20, 40]) {
      for (const tools of [[], [5], [5, 5, 5], Array(12).fill(15)]) {
        for (const textLines of [0, 3, 200]) {
          const p = planLiveRegion({
            maxHeight,
            rows: 30,
            tools,
            textLines,
            thinkingLines: textLines ? 0 : 6,
          });
          const used =
            (p.spinner ? 1 : 0) +
            (p.spinnerMargin ? 1 : 0) +
            p.toolLines.reduce((n, l) => n + 2 + l, 0) +
            (p.moreLine ? 1 : 0) +
            (p.textLines ? p.textLines + 1 : 0) +
            (p.thinkingLines ? p.thinkingLines + 1 : 0);
          expect(used).toBeLessThanOrEqual(Math.max(0, maxHeight));
        }
      }
    }
  });

  it('gives streamed text room next to a running tool', () => {
    const p = planLiveRegion({
      maxHeight: 20,
      rows: 40,
      tools: [5],
      textLines: 50,
      thinkingLines: 0,
    });
    expect(p.toolLines).toEqual([5]);
    expect(p.textLines).toBeGreaterThanOrEqual(8);
  });

  it.each([12, 24, 40])('renders within the budget on a %i-row terminal', rows => {
    const ui = makeUi({
      theme,
      glyphs,
      width: 60,
      rows,
      cwd: process.cwd(),
      version: '2',
      reducedMotion: true,
    });
    const running = Array.from({ length: 6 }, (_, i) => ({
      id: String(i),
      name: 'shell',
      input: { command: `build step ${i} with a very long command line that would wrap otherwise` },
      status: 'running' as const,
      output: Array.from({ length: 30 }, (_, j) => `log ${j} ${'x'.repeat(90)}`).join('\n'),
      startedAt: 0,
    }));
    const streaming = Array.from(
      { length: 80 },
      (_, i) => `Paragraph line ${i} ${'word '.repeat(30)}`
    ).join('\n\n');
    const maxHeight = rows - 8;
    const frame =
      render(
        <UiContext.Provider value={ui}>
          <LiveRegion
            busy
            streaming={streaming}
            thinking=""
            running={running}
            verbose
            showThinking={false}
            rows={rows}
            maxHeight={maxHeight}
          />
        </UiContext.Provider>
      ).lastFrame() ?? '';
    // Ink's first frame starts with the margin of the first card; count every line.
    expect(frame.split('\n').length).toBeLessThanOrEqual(maxHeight);
    for (const line of frame.split('\n')) expect(line.length).toBeLessThanOrEqual(60);
  });
});
