import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionEngine } from '@shell-ai/core';

import { TuiController } from '../tui/controller.js';
import { parseKeys } from '../tui/keys.js';
import { displayUserText, messagesToItems } from '../tui/store.js';
import {
  conversationMarkdown,
  findCommand,
  osc52,
  parseConfigValue,
  runCommand,
} from '../tui/commands.js';

function fakeAdapter() {
  let mode = 'auto';
  return {
    approvalHandler: null as any,
    getAgent: () => ({
      getModel: () => 'test-model',
      getContextWindow: () => 8192,
      getHistory: () => [],
      estimateHistoryTokens: () => 0,
      getTools: () => [],
      getModelInfo: async () => ({
        name: 'test-model',
        capabilities: { tools: true, thinking: true, vision: false },
      }),
    }),
    getMode: () => mode,
    setMode: (m: string) => (mode = m),
    getModeBeforePlan: () => 'auto',
    getResumedMessageCount: () => 0,
    getSessionId: () => 'session-1',
    getEnvironment: () => ({ gitBranch: 'main', shells: [] }),
    setApprovalHandler(fn: any) {
      this.approvalHandler = fn;
    },
    run: async function* () {},
    cancel: vi.fn(),
    listSessions: () => [],
    listModelNames: async () => ['test-model', 'other-model'],
    getModelDetails: async (name: string) => ({
      name,
      contextLength: 32768,
      parameterSize: '8B',
      capabilities: {
        tools: name !== 'other-model',
        thinking: name !== 'other-model',
        vision: false,
      },
    }),
    clearHistory: vi.fn(),
    markFileRead: vi.fn(),
    getFacts: () => ({ list: () => [] }),
  };
}

describe('screen, conversation and display commands', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tui-p4-'));
  });
  afterEach(async () => {
    await fs.remove(dir);
  });

  const setup = () => {
    const adapter = fakeAdapter();
    const onClearScreen = vi.fn();
    const controller = new TuiController({
      adapter: adapter as any,
      configManager: { getConfig: () => ({}), getConfigPath: () => 'config.json' } as any,
      mcpManager: { getConnections: () => [] } as any,
      onExit: vi.fn(),
      onClearScreen,
      historyFile: path.join(dir, 'history.json'),
    });
    return { controller, adapter, onClearScreen };
  };
  const keys = (c: TuiController, data: string) => c.handleKeys(parseKeys(data));
  const tick = () => new Promise(r => setTimeout(r, 30));

  it('/clear clears the screen but keeps the conversation', async () => {
    const { controller, adapter, onClearScreen } = setup();
    keys(controller, '/clear\r');
    await tick();
    expect(onClearScreen).toHaveBeenCalled();
    expect(adapter.clearHistory).not.toHaveBeenCalled();
    expect(controller.getState().items.map(i => i.kind)).toEqual(['banner']);
    expect(controller.getState().hint).toContain('conversation continues');
  });

  it('/new starts a new conversation', async () => {
    const { controller, adapter, onClearScreen } = setup();
    keys(controller, '/new\r');
    await tick();
    expect(adapter.clearHistory).toHaveBeenCalled();
    expect(onClearScreen).toHaveBeenCalled();
  });

  it('Ctrl+O and Ctrl+T reprint the transcript in the new mode', () => {
    const { controller, onClearScreen } = setup();
    const epoch = controller.getState().epoch;
    keys(controller, '\x0f'); // Ctrl+O
    expect(controller.getState().verbose).toBe(true);
    expect(controller.getState().epoch).toBe(epoch + 1);
    expect(onClearScreen).toHaveBeenCalledTimes(1);
    keys(controller, '\x14'); // Ctrl+T
    expect(controller.getState().showThinking).toBe(true);
    expect(controller.getState().epoch).toBe(epoch + 2);
  });

  it('/mode opens a picker; filtering and Enter apply the choice', async () => {
    const { controller, adapter } = setup();
    keys(controller, '/mode\r');
    await tick();
    expect(controller.getState().picker?.title).toBe('Permission mode');
    keys(controller, 'pla');
    expect(controller.pickerItems().map(i => i.value)).toEqual(['plan']);
    keys(controller, '\r');
    await tick();
    expect(adapter.getMode()).toBe('plan');
    expect(controller.getState().mode).toBe('plan');
    expect(controller.getState().picker).toBeUndefined();
  });

  it('/model picker shows capability badges', async () => {
    const { controller } = setup();
    keys(controller, '/model\r');
    await tick();
    await tick();
    const items = controller.pickerItems();
    expect(items.map(i => i.value)).toEqual(['test-model', 'other-model']);
    expect(items[0].badges).toEqual(['tools', 'thinking', '32k ctx']);
    expect(items[1].badges).toContain('no tools');
    expect(items[0].current).toBe(true);
    keys(controller, '\x1b');
    expect(controller.getState().picker).toBeUndefined();
  });

  it('/logs opens the log screen; q closes it', async () => {
    const { controller } = setup();
    keys(controller, '/logs\r');
    await tick();
    expect(controller.getState().screen).toBe('logs');
    keys(controller, '3');
    expect(controller.getState().logFilter).toBe('warn');
    keys(controller, 'q');
    expect(controller.getState().screen).toBeUndefined();
  });

  it('rebuilds the transcript of a resumed session', () => {
    const items = messagesToItems([
      { role: 'user', content: '<memory>\n- x\n</memory>\n\nfix the bug' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'a', name: 'read_file', arguments: { path: 'a.js' } }],
      },
      { role: 'tool', toolCallId: 'a', toolName: 'read_file', content: '1\tcode' },
      { role: 'assistant', content: 'Fixed.' },
    ]);
    expect(items.map(i => i.kind)).toEqual(['user', 'tool', 'assistant']);
    expect(items[0]).toMatchObject({ text: 'fix the bug' });
    expect(items[1]).toMatchObject({
      tool: { name: 'read_file', input: { path: 'a.js' }, status: 'ok' },
    });
  });

  it('hides attached file contents in the displayed user text', () => {
    expect(displayUserText('see @a.md\n\n<file path="/x/a.md">\nsecret body\n</file>')).toBe(
      'see @a.md\n(attached: /x/a.md)'
    );
  });
});

describe('markdown lists', () => {
  it('renders compact bullets instead of indented asterisks', async () => {
    const { renderMarkdown } = await import('../tui/markdown.js');
    // eslint-disable-next-line no-control-regex
    const plain = renderMarkdown('Checks:\n\n- first item\n- second item\n  - nested', 80).replace(
      /\x1b\[[0-9;]*m/g,
      ''
    );
    const lines = plain.split('\n').filter(l => l.trim());
    expect(lines).toContain('• first item');
    expect(lines).toContain('• second item');
    expect(lines.some(l => /^ {2}• nested/.test(l))).toBe(true);
    expect(plain).not.toMatch(/^\s*\* /m);
  });

  it('renders bold, code and links inside list items', async () => {
    const { renderMarkdown } = await import('../tui/markdown.js');
    const md =
      '- **GitHub**: [aider](https://github.com/Aider-AI/aider)\n- **Install**: `pip install x`\n  - nested *word*';
    // eslint-disable-next-line no-control-regex
    const plain = renderMarkdown(md, 100).replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain).not.toMatch(/\*\*|`|\]\(/);
    expect(plain).toContain('• GitHub: aider');
    expect(plain).toContain('• Install: pip install x');
    expect(plain).toContain('  • nested word');
  });

  it('keeps nested and loose lists free of blank lines between items', async () => {
    const { tidyLists } = await import('../tui/markdown.js');
    // marked-terminal's colour output for a nested list: each blank line between items is
    // indented and holds a reset code. A truly empty line ends the list and must stay.
    const R = '\u001b[0m';
    const rendered = `  * ${R}Features:\n      * ${R}one${R}\n        ${R}\n      * ${R}two${R}\n  * ${R}Install${R}\n\n${R}After the list.${R}`;
    // eslint-disable-next-line no-control-regex
    const plain = tidyLists(rendered).replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain).toBe('• Features:\n  • one\n  • two\n• Install\n\nAfter the list.');
  });
});

describe('markdown tables', () => {
  // eslint-disable-next-line no-control-regex
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
  const widest = (s: string) =>
    Math.max(
      ...strip(s)
        .split('\n')
        .map(l => l.length)
    );
  const wide =
    '| Area | Issues | Actions |\n|---|---|---|\n' +
    '| Architecture | No clear separation of concerns, platform code lives in `MainActivity` and the handler. | • Add an iOS implementation of the same contract.<br>• Extract platform logic into a plugin. |\n';

  it('keeps a small table at its natural size', async () => {
    const { renderMarkdown } = await import('../tui/markdown.js');
    const plain = strip(renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |', 80));
    expect(plain.split('\n')).toContain('│ 1 │ 2 │');
  });

  it('wraps cells so a wide table fits the width, with <br> as a line break', async () => {
    const { renderMarkdown } = await import('../tui/markdown.js');
    const out = renderMarkdown(wide, 70);
    expect(widest(out)).toBeLessThanOrEqual(70);
    const plain = strip(out);
    expect(plain).toMatch(/^┌/m);
    expect(plain).not.toContain('<br>');
    expect(plain).toMatch(/│ • Extract/);
    expect(plain).toContain('MainActivity');
  });

  it('lists each row as "Header: value" when the columns cannot fit', async () => {
    const { renderMarkdown } = await import('../tui/markdown.js');
    const out = renderMarkdown(wide, 30);
    expect(widest(out)).toBeLessThanOrEqual(30);
    expect(strip(out)).toContain('│ Area: Architecture');
  });

  it('breaks words longer than a column instead of cutting them off', async () => {
    const { renderTable } = await import('../tui/markdown.js');
    const path = 'packages/core/src/extensions/skills.ts';
    const out = strip(
      renderTable(['File', 'Note'], [[path, 'a long note that needs wrapping here']], 40)
    );
    expect(widest(out)).toBeLessThanOrEqual(40);
    expect(out).not.toContain('…');
    const firstColumn = out
      .split('\n')
      .filter(l => l.startsWith('│'))
      .map(l => l.split('│')[1].trim())
      .join('');
    expect(firstColumn).toBe(`File${path}`);
  });
});

describe('command helpers', () => {
  it('parses and validates config values', () => {
    expect(parseConfigValue('temperature', '0.2')).toEqual({ ok: true, value: 0.2 });
    expect(parseConfigValue('temperature', '5').ok).toBe(false);
    expect(parseConfigValue('think', 'off')).toEqual({ ok: true, value: false });
    expect(parseConfigValue('theme', 'neon').ok).toBe(false);
    expect(parseConfigValue('nope', '1').ok).toBe(false);
  });

  it('builds an OSC 52 clipboard sequence', () => {
    expect(osc52('hi')).toBe(`\x1b]52;c;${Buffer.from('hi').toString('base64')}\x07`);
  });

  it('exports the conversation as Markdown', () => {
    const md = conversationMarkdown(
      [
        { role: 'user', content: 'hello' },
        {
          role: 'assistant',
          content: 'Hi!',
          toolCalls: [{ id: 'a', name: 'glob', arguments: { pattern: '*.ts' } }],
        },
        { role: 'tool', toolCallId: 'a', toolName: 'glob', content: 'a.ts' },
      ],
      { model: 'm', session: 's' }
    );
    expect(md).toContain('## You\n\nhello');
    expect(md).toContain('## Shell AI\n\nHi!');
    expect(md).toContain('glob result');
  });

  it('builds a per-turn timeline from log entries', async () => {
    const { traceText } = await import('../tui/commands.js');
    const logs = [
      {
        message: 'Model call',
        source: 'agent',
        details: {
          turnId: 't1',
          ms: 2000,
          promptTokens: 900,
          completionTokens: 40,
          tokensPerSecond: 31,
          toolCalls: ['read_file'],
        },
      },
      {
        message: 'Tool call',
        source: 'agent',
        details: { turnId: 't1', tool: 'read_file', ok: true, ms: 12 },
      },
      {
        message: 'Model call',
        source: 'agent',
        details: { turnId: 't1', ms: 1500, promptTokens: 1000, completionTokens: 30 },
      },
      { message: 'Session started', source: 'cli' },
    ];
    const text = traceText(logs);
    expect(text).toContain('**Turn t1**: model 3.5s, tools 0.0s');
    expect(text).toContain('- model 2.0s (900 in / 40 out, 31 tok/s) → read_file');
    expect(text).toContain('- ✓ read_file 0.0s');
    expect(traceText([])).toContain('No turns');
  });

  it('resolves aliases', () => {
    expect(findCommand('quit')?.name).toBe('exit');
    expect(findCommand('reset')?.name).toBe('new');
  });

  it('/permissions adds rules to the engine and saves them', async () => {
    const engine = new PermissionEngine();
    const saved: any[] = [];
    const adapter: any = { getAgent: () => ({ permissions: engine, getModel: () => 'm' }) };
    const configManager: any = { getConfig: () => ({}), updateConfig: (u: any) => saved.push(u) };
    const ctx = { adapter, configManager, mcpManager: {} as any, stats: () => ({}) as any };
    const result = await runCommand('/permissions allow shell(npm test*)', ctx);
    expect(result).toMatchObject({ kind: 'text', tone: 'success' });
    expect(engine.getRules().allow).toEqual(['shell(npm test*)']);
    expect(saved[0]).toEqual({ permissions: { allow: ['shell(npm test*)'], deny: [] } });
    const listing = await runCommand('/permissions', ctx);
    expect(listing.kind === 'text' && listing.text).toContain('shell(npm test*)');
  });
});
