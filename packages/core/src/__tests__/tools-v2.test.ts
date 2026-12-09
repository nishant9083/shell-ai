import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCoreTools, CoreToolServices } from '../tools/v2/index.js';
import { htmlToMarkdown, createWebFetchTool } from '../tools/v2/web-fetch.js';
import { shellInvocation } from '../tools/v2/shell.js';
import { applyEdits, looksLikeHelperFile } from '../tools/v2/file-tools.js';
import { AgentTool, ToolContext, ToolUpdate } from '../tools/tool.js';
import {
  agentCommandEnv,
  createSessionTempDir,
  detectShells,
  tempRoot,
} from '../context/environment.js';
import { PermissionEngine } from '../permissions/engine.js';
import { migrateToolNames, DEFAULT_TOOLS } from '../config/config.js';

import { MockProvider, call, collect, done, makeAgent, text } from './helpers.js';

let dir: string;
let tools: Record<string, AgentTool>;
let services: CoreToolServices;
let updates: ToolUpdate[];

const ctx = (turnId = 't1', vision = false): ToolContext => ({
  signal: new AbortController().signal,
  cwd: dir,
  turnId,
  vision,
  emit: u => updates.push(u),
});
const run = (
  name: string,
  input: Record<string, unknown>,
  turnId?: string,
  options: { vision?: boolean } = {}
) => {
  const v = tools[name].validate(input);
  if (!v.ok) throw new Error(v.issues);
  return tools[name].run(v.value, ctx(turnId, options.vision));
};
const shells = detectShells();

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-ai-tools-'));
  const core = createCoreTools({ shells, env: agentCommandEnv(path.join(dir, 'scratch')) });
  tools = Object.fromEntries(core.tools.map(t => [t.name, t]));
  services = core.services;
  updates = [];
});

afterEach(async () => {
  await services.shells.killAll();
  await fs.remove(dir);
});

describe('read_file', () => {
  it('returns numbered lines and supports ranges', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\nfour');
    const all = await run('read_file', { path: 'a.txt' });
    expect(all.content).toBe('1\tone\n2\ttwo\n3\tthree\n4\tfour');
    const part = await run('read_file', { path: 'a.txt', offset: 2, limit: 2 });
    expect(part.content).toContain('2\ttwo\n3\tthree');
    expect(part.content).toContain('Showing lines 2-3 of 4');
  });

  it('refuses binary files and reports missing ones', async () => {
    fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.from([0, 1, 2, 3]));
    expect((await run('read_file', { path: 'b.bin' })).ok).toBe(false);
    expect((await run('read_file', { path: 'nope.txt' })).error).toContain('not found');
  });

  it('attaches an image for a model with vision', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    fs.writeFileSync(path.join(dir, 'shot.PNG'), png);

    const result = await run('read_file', { path: 'shot.PNG' }, undefined, { vision: true });

    expect(result.ok).toBe(true);
    expect(result.content).toContain('image/png');
    expect(result.images).toEqual([`data:image/png;base64,${png.toString('base64')}`]);
    expect(result.display).toMatchObject({ image: true, bytes: png.length });
  });

  it('explains that the model cannot see images instead of reading them as binary', async () => {
    fs.writeFileSync(path.join(dir, 'photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0]));

    const result = await run('read_file', { path: 'photo.jpg' });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('cannot see images');
    expect(result.images).toBeUndefined();
  });
});

describe('edit_file / write_file / multi_edit', () => {
  const file = () => path.join(dir, 'src.ts');

  it('requires reading a file before editing it', async () => {
    fs.writeFileSync(file(), 'const a = 1;\n');
    const result = await run('edit_file', {
      path: file(),
      old_string: 'a = 1',
      new_string: 'a = 2',
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('have not read');
  });

  it('replaces a unique match and rejects ambiguous or missing ones', async () => {
    fs.writeFileSync(file(), 'x = 1\ny = 1\nx = 1\n');
    await run('read_file', { path: file() });
    expect(
      (await run('edit_file', { path: file(), old_string: 'x = 1', new_string: 'x = 2' })).error
    ).toContain('matches 2 places');
    expect(
      (await run('edit_file', { path: file(), old_string: 'z = 9', new_string: 'z' })).error
    ).toContain('not found');
    const ok = await run('edit_file', { path: file(), old_string: 'y = 1', new_string: 'y = 5' });
    expect(ok.ok).toBe(true);
    expect(fs.readFileSync(file(), 'utf8')).toBe('x = 1\ny = 5\nx = 1\n');
    await run('edit_file', {
      path: file(),
      old_string: 'x = 1',
      new_string: 'x = 0',
      replace_all: true,
    });
    expect(fs.readFileSync(file(), 'utf8')).toBe('x = 0\ny = 5\nx = 0\n');
  });

  it('keeps CRLF line endings when the model writes \\n', () => {
    const result = applyEdits(
      'a\r\nb\r\nc\r\n',
      [{ old_string: 'a\nb', new_string: 'a\nB\nb' }],
      'f'
    );
    expect(result).toEqual({ text: 'a\r\nB\r\nb\r\nc\r\n' });
  });

  it('refuses to edit a file that changed after it was read', async () => {
    fs.writeFileSync(file(), 'v1\n');
    await run('read_file', { path: file() });
    fs.writeFileSync(file(), 'changed by user\n');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file(), future, future);
    const result = await run('edit_file', { path: file(), old_string: 'changed', new_string: 'x' });
    expect(result.error).toContain('modified since you last read it');
  });

  it('multi_edit applies all edits or none', async () => {
    fs.writeFileSync(file(), 'alpha\nbeta\n');
    await run('read_file', { path: file() });
    const bad = await run('multi_edit', {
      path: file(),
      edits: [
        { old_string: 'alpha', new_string: 'ALPHA' },
        { old_string: 'missing', new_string: 'x' },
      ],
    });
    expect(bad.ok).toBe(false);
    expect(fs.readFileSync(file(), 'utf8')).toBe('alpha\nbeta\n');
    const good = await run('multi_edit', {
      path: file(),
      edits: [
        { old_string: 'alpha', new_string: 'ALPHA' },
        { old_string: 'beta', new_string: 'BETA' },
      ],
    });
    expect(good.ok).toBe(true);
    expect(fs.readFileSync(file(), 'utf8')).toBe('ALPHA\nBETA\n');
  });

  it('creates new files without a prior read, and checkpoints allow undo', async () => {
    fs.writeFileSync(file(), 'original\n');
    await run('read_file', { path: file() }, 'turn1');
    await run('edit_file', { path: file(), old_string: 'original', new_string: 'edited' }, 'turn1');
    await run('write_file', { path: 'new/dir/created.txt', content: 'hello' }, 'turn1');
    expect(fs.existsSync(path.join(dir, 'new/dir/created.txt'))).toBe(true);

    const undone = services.checkpoints.undoLast()!;
    expect(undone.restored).toEqual([file()]);
    expect(fs.readFileSync(file(), 'utf8')).toBe('original\n');
    expect(fs.existsSync(path.join(dir, 'new/dir/created.txt'))).toBe(false);
    expect(services.checkpoints.undoLast()).toBeUndefined();
  });

  it('keeps one checkpoint per turn, so undo reverts exactly the last turn', async () => {
    fs.writeFileSync(file(), 'v0\n');
    services.checkpoints.begin('turn1');
    await run('read_file', { path: file() }, 'turn1');
    await run('edit_file', { path: file(), old_string: 'v0', new_string: 'v1' }, 'turn1');
    // A later edit in the same turn (e.g. by a subagent) keeps the state before the turn.
    await run('edit_file', { path: file(), old_string: 'v1', new_string: 'v2' }, 'turn1');
    services.checkpoints.begin('turn2'); // a turn that changes no files

    const second = services.checkpoints.undoLast()!;
    expect(second).toMatchObject({ turnId: 'turn2', restored: [], deleted: [] });
    expect(fs.readFileSync(file(), 'utf8')).toBe('v2\n');

    const first = services.checkpoints.undoLast()!;
    expect(first).toMatchObject({ turnId: 'turn1', restored: [file()] });
    expect(fs.readFileSync(file(), 'utf8')).toBe('v0\n');
  });
});

describe('list_dir / glob / grep', () => {
  beforeEach(() => {
    fs.outputFileSync(path.join(dir, '.gitignore'), 'build/\n*.log\n');
    fs.outputFileSync(path.join(dir, 'src/app.ts'), 'export function login() {}\n');
    fs.outputFileSync(
      path.join(dir, 'src/util/helpers.ts'),
      '// TODO: tidy\nexport const x = 1;\n'
    );
    fs.outputFileSync(path.join(dir, 'build/out.js'), 'function login() {}');
    fs.outputFileSync(path.join(dir, 'debug.log'), 'login failed');
    fs.outputFileSync(path.join(dir, 'node_modules/pkg/index.js'), 'login');
  });

  it('list_dir shows a tree without ignored files', async () => {
    const result = await run('list_dir', { depth: 3 });
    expect(result.content).toContain('src/\n  app.ts\n  util/\n    helpers.ts');
    expect(result.content).not.toContain('build');
    expect(result.content).not.toContain('debug.log');
    expect(result.content).not.toContain('node_modules');
  });

  it('glob matches by name anywhere and respects .gitignore', async () => {
    const result = await run('glob', { pattern: '*.ts' });
    const lines = result.content
      .split('\n')
      .map(l => l.replace(/\\/g, '/'))
      .sort();
    expect(lines).toEqual(['src/app.ts', 'src/util/helpers.ts']);
  });

  it('grep finds content, lists files and counts, skipping ignored files', async () => {
    const content = await run('grep', { pattern: 'function\\s+login' });
    expect(content.content.replace(/\\/g, '/')).toMatch(/src\/app\.ts:1:export function login/);
    expect(content.content).not.toContain('build');
    const files = await run('grep', { pattern: 'TODO|login', output_mode: 'files' });
    expect(files.content.split('\n')).toHaveLength(2);
    const none = await run('grep', { pattern: 'kubernetes' });
    expect(none.content).toContain('No matches');
  });
});

describe('shell', () => {
  it('detects at least one shell', () => {
    expect(shells.length).toBeGreaterThan(0);
  });

  it('builds correct invocations per shell', () => {
    expect(shellInvocation({ name: 'bash', path: '/bin/bash', label: '' }, 'ls')).toEqual({
      file: '/bin/bash',
      args: ['-c', 'ls'],
    });
    const cmd = shellInvocation({ name: 'cmd', path: 'cmd.exe', label: '' }, 'dir');
    expect(cmd.verbatim).toBe(true);
    expect(cmd.args.at(-1)).toBe('"chcp 65001 >nul & dir"');
    const pwsh = shellInvocation({ name: 'pwsh', path: 'pwsh', label: '' }, 'Get-Date', 'linux');
    expect(pwsh.args).toContain('-NonInteractive');
    expect(pwsh.args).not.toContain('-ExecutionPolicy');
    expect(pwsh.args.at(-1)).toContain('exit $LASTEXITCODE');
  });

  it.each(shells.map(s => [s.name]))(
    'runs commands, exit codes and injected env in %s',
    async name => {
      const okRun = await run('shell', {
        command:
          'node -e "console.log(process.env.SHELL_AI_TMPDIR + \'|\' + process.env.GIT_TERMINAL_PROMPT)"',
        shell: name,
      });
      expect(okRun.ok).toBe(true);
      expect(okRun.content).toContain('Exit code: 0');
      expect(okRun.content).toContain(`${path.join(dir, 'scratch')}|0`);
      expect(updates.some(u => u.type === 'output')).toBe(true);

      const failRun = await run('shell', { command: 'node -e "process.exit(3)"', shell: name });
      expect(failRun.ok).toBe(false);
      expect(failRun.content).toContain('Exit code: 3');
    },
    30000
  );

  it('stops commands that exceed the timeout', async () => {
    const result = await run('shell', {
      command: 'node -e "setTimeout(()=>{}, 20000)"',
      timeout_ms: 1500,
    });
    expect(result.ok).toBe(false);
    expect(result.content).toContain('Timed out');
  }, 30000);

  it('runs background jobs that can be read and stopped', async () => {
    const started = await run('shell', {
      command: 'node -e "setInterval(()=>console.log(\'tick\'), 200)"',
      run_in_background: true,
    });
    expect(started.content).toContain('bg1');
    const output = await run('shell_output', { id: 'bg1', wait_ms: 800 });
    expect(output.content).toContain('running');
    expect(output.content).toContain('tick');
    expect((await run('shell_kill', { id: 'bg1' })).ok).toBe(true);
    expect((await run('shell_output', { id: 'nope' })).ok).toBe(false);
  }, 30000);

  it('rejects unknown shells', () => {
    const validation = tools.shell.validate({ command: 'ls', shell: 'tcsh' });
    expect(validation.ok).toBe(false);
  });
});

describe('todo_write', () => {
  it('stores the list, emits it, and allows one item in progress', async () => {
    const todos = [
      { content: 'Read code', status: 'completed' },
      { content: 'Fix bug', status: 'in_progress' },
      { content: 'Run tests', status: 'pending' },
    ];
    const result = await run('todo_write', { todos });
    expect(result.content).toContain('1/3 done');
    expect(services.todos.items).toHaveLength(3);
    expect(updates).toContainEqual({ type: 'todos', items: todos });
    const bad = await run('todo_write', {
      todos: [
        { content: 'a', status: 'in_progress' },
        { content: 'b', status: 'in_progress' },
      ],
    });
    expect(bad.ok).toBe(false);
  });
});

describe('web_fetch', () => {
  it('converts HTML to Markdown, dropping navigation and scripts', async () => {
    const { title, markdown } = await htmlToMarkdown(
      `<html><head><title>Docs</title><script>x()</script></head><body><nav>menu</nav>
       <main><h1>Install</h1><p>Run <code>npm i</code> then see <a href="/guide">the guide</a>.</p>
       <ul><li>fast</li><li>small</li></ul><pre>line1\nline2</pre></main></body></html>`,
      'https://example.com/docs/'
    );
    expect(title).toBe('Docs');
    expect(markdown).toContain('# Install');
    expect(markdown).toContain('Run `npm i` then see [the guide](https://example.com/guide).');
    expect(markdown).toContain('- fast\n- small');
    expect(markdown).toContain('```\nline1\nline2\n```');
    expect(markdown).not.toContain('menu');
    expect(markdown).not.toContain('x()');
  });

  it('fetches through the given fetch implementation', async () => {
    const tool = createWebFetchTool(
      (async () =>
        new Response('<main><p>Hello docs</p></main>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })) as unknown as typeof fetch
    );
    const result = await tool.run({ url: 'https://example.com' }, ctx());
    expect(result.ok).toBe(true);
    expect(result.content).toContain('Hello docs');
  });
});

describe('environment and permissions', () => {
  it('injects non-interactive variables', () => {
    const env = agentCommandEnv('/tmp/x');
    expect(env).toMatchObject({
      SHELL_AI_TMPDIR: '/tmp/x',
      GIT_TERMINAL_PROMPT: '0',
      PAGER: 'cat',
      CI: '1',
    });
  });

  it('creates a session temp dir and removes stale ones', () => {
    const stale = path.join(tempRoot(), `stale-test-${Date.now()}`);
    fs.mkdirSync(stale, { recursive: true });
    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    const created = createSessionTempDir(`test-${Date.now()}`);
    expect(fs.existsSync(created)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
    fs.rmSync(created, { recursive: true, force: true });
  });

  it('allows writes inside trusted directories without asking', () => {
    const engine = new PermissionEngine({ trustedDirs: [path.join(dir, 'scratch')] });
    expect(
      engine.check(tools.write_file, { path: path.join(dir, 'scratch', 'a.py') }).behavior
    ).toBe('allow');
    expect(engine.check(tools.write_file, { path: path.join(dir, 'a.py') }).behavior).toBe('ask');
    expect(
      engine.check(tools.write_file, { path: path.join(dir, 'scratch', '..', 'a.py') }).behavior
    ).toBe('ask');
  });

  it('suggests and matches site-scoped rules for web_fetch', () => {
    const engine = new PermissionEngine();
    const decision = engine.check(tools.web_fetch, {
      url: 'https://docs.python.org/3/library/os.html',
    });
    expect(decision).toMatchObject({
      behavior: 'ask',
      suggestedRule: 'web_fetch(https://docs.python.org/**)',
    });
    engine.allowForSession('web_fetch(https://docs.python.org/**)');
    expect(
      engine.check(tools.web_fetch, { url: 'https://docs.python.org/3/tutorial/' }).behavior
    ).toBe('allow');
    expect(engine.check(tools.web_fetch, { url: 'https://evil.example.com/' }).behavior).toBe(
      'ask'
    );
  });

  it('migrates v1 tool names', () => {
    const v1Defaults = [
      'file-read',
      'file-write',
      'file-edit',
      'file-search',
      'shell-exec',
      'directory-list',
      'current-directory',
      'web-search',
      'wikipedia-search',
      'memory-list',
      'memory-retrieve',
      'memory-add',
      'memory-delete',
      'file-grep',
      'grep-replace',
      'search-file-content',
    ];
    expect(migrateToolNames(v1Defaults)).toEqual(DEFAULT_TOOLS);
    expect(migrateToolNames(['file-read'])).toEqual([
      'read_file',
      'repo_map',
      'todo_write',
      'task',
      'skill',
      'web_fetch',
    ]);
    expect(migrateToolNames(['read_file', 'grep'])).toEqual(['read_file', 'grep']);
  });
});

describe('agent integration', () => {
  it('relays live shell output and todo updates as events', async () => {
    const provider = new MockProvider([
      [call('todo_write', { todos: [{ content: 'Say hi', status: 'in_progress' }] }), done()],
      [call('shell', { command: 'node -e "console.log(\'hello from shell\')"' }), done()],
      [text('done'), done()],
    ]);
    const { agent } = makeAgent(
      provider,
      [tools.todo_write, tools.shell],
      () => ({ decision: 'allow_once' }),
      {
        cwd: () => dir,
      }
    );

    const events = await collect(agent.run('go'));

    expect(events.some(e => e.type === 'todos')).toBe(true);
    const output = events
      .filter(e => e.type === 'tool_output')
      .map(e => (e as any).text)
      .join('');
    expect(output).toContain('hello from shell');
    const endIndex = events.findIndex(e => e.type === 'tool_end' && e.name === 'shell');
    const outIndex = events.findIndex(e => e.type === 'tool_output');
    expect(outIndex).toBeLessThan(endIndex);
  }, 30000);

  it('rewinds the last turn', async () => {
    const provider = new MockProvider([
      [text('a'), done()],
      [text('b'), done()],
    ]);
    const { agent } = makeAgent(provider, []);
    await collect(agent.run('first'));
    await collect(agent.run('second'));
    expect(agent.rewindLastTurn()).toBe('second');
    expect(agent.getHistory().map(m => m.content)).toEqual(['first', 'a']);
  });
});

describe('scratch directory guidance', () => {
  const cwd = path.resolve('/proj');
  const scratch = path.resolve('/tmp/shell-ai/s1');
  const at = (...p: string[]) => path.join(cwd, ...p);

  it('flags new helper scripts in the project, not real files or tests', () => {
    expect(looksLikeHelperFile(at('run_eval.js'), cwd, scratch)).toBe(true);
    expect(looksLikeHelperFile(at('run_eval.ts'), cwd, scratch)).toBe(true);
    expect(looksLikeHelperFile(at('debug.py'), cwd, scratch)).toBe(true);
    expect(looksLikeHelperFile(at('tmp-notes.txt'), cwd, scratch)).toBe(true);
    expect(looksLikeHelperFile(at('src', 'runner.ts'), cwd, scratch)).toBe(false);
    expect(looksLikeHelperFile(at('test_stats.py'), cwd, scratch)).toBe(false);
    expect(looksLikeHelperFile(at('tests', 'debug-helpers.ts'), cwd, scratch)).toBe(false);
    expect(looksLikeHelperFile(path.join(scratch, 'run_eval.js'), cwd, scratch)).toBe(false);
  });
});
