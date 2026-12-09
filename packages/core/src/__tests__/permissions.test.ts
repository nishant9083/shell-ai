import * as path from 'path';

import { describe, expect, it } from 'vitest';

import { createAutoReviewer, parseVerdict } from '../permissions/auto-review.js';
import {
  PermissionEngine,
  isDestructiveCommand,
  normalizePermissionMode,
  parseRule,
} from '../permissions/engine.js';
import { MockProvider, done, text } from './helpers.js';
import { AgentTool, ToolKind } from '../tools/tool.js';

const tool = (name: string, kind: ToolKind): AgentTool => ({
  name,
  kind,
  description: '',
  parameters: {},
  validate: input => ({ ok: true, value: input }),
  run: async () => ({ ok: true, content: '' }),
});

const shell = tool('shell-exec', 'exec');
const write = tool('file-write', 'write');
const read = tool('file-read', 'read');

describe('parseRule', () => {
  it('parses tool and pattern', () => {
    expect(parseRule('shell-exec(npm test*)')).toEqual({
      tool: 'shell-exec',
      pattern: 'npm test*',
    });
    expect(parseRule('web-search')).toEqual({ tool: 'web-search', pattern: undefined });
  });
});

describe('isDestructiveCommand', () => {
  it.each([
    'rm -rf /',
    'sudo rm -rf ~',
    'mkfs.ext4 /dev/sda1',
    'echo x && shutdown -h now',
    'format c:',
  ])('blocks %s', cmd => expect(isDestructiveCommand(cmd)).toBe(true));

  it.each([
    'rm -rf ./build',
    'rm -rf /tmp/shell-ai-test',
    'git commit -m "fix shutdown handling"',
    'grep -r reboot docs/',
    'npm run format',
  ])('allows %s', cmd => expect(isDestructiveCommand(cmd)).toBe(false));
});

describe('PermissionEngine', () => {
  it('manual mode allows reads and asks for writes and exec, with no review', () => {
    const engine = new PermissionEngine({ mode: 'manual' });
    expect(engine.check(read, { path: 'a' }).behavior).toBe('allow');
    expect(engine.check(write, { path: 'a' })).toMatchObject({ behavior: 'ask' });
    expect(engine.check(shell, { command: 'ls' })).not.toHaveProperty('review');
  });

  it('auto is the default: edits inside the project run, other asks go to review', () => {
    const project = path.resolve('project');
    const engine = new PermissionEngine({ projectDir: project });
    expect(engine.getMode()).toBe('auto');
    expect(engine.check(write, { path: path.join(project, 'src/a.ts') }).behavior).toBe('allow');
    expect(engine.check(write, { path: path.resolve('elsewhere.txt') })).toMatchObject({
      behavior: 'ask',
      review: true,
    });
    expect(engine.check(shell, { command: 'npm test' })).toMatchObject({
      behavior: 'ask',
      review: true,
    });
    // The deny-list still comes first.
    expect(engine.check(shell, { command: 'rm -rf /' }).behavior).toBe('deny');
  });

  it('accepts the pre-2.0 mode names', () => {
    expect(normalizePermissionMode('default')).toBe('manual');
    expect(normalizePermissionMode('acceptEdits')).toBe('auto');
    expect(normalizePermissionMode('bypass')).toBe('bypass');
    expect(normalizePermissionMode('nope')).toBeUndefined();
    expect(new PermissionEngine({ mode: 'default' }).getMode()).toBe('manual');
  });

  it('plan mode denies anything that is not read-only', () => {
    const engine = new PermissionEngine({ mode: 'plan' });
    expect(engine.check(read, {}).behavior).toBe('allow');
    expect(engine.check(write, {}).behavior).toBe('deny');
    expect(engine.check(shell, { command: 'ls' }).behavior).toBe('deny');
  });

  it('bypass allows everything except destructive commands and deny rules', () => {
    const engine = new PermissionEngine({ mode: 'bypass', deny: ['shell-exec(git push*)'] });
    expect(engine.check(shell, { command: 'ls' }).behavior).toBe('allow');
    expect(engine.check(shell, { command: 'rm -rf /' }).behavior).toBe('deny');
    expect(engine.check(shell, { command: 'git push --force' }).behavior).toBe('deny');
  });

  it('applies allow rules by tool and pattern', () => {
    const engine = new PermissionEngine({ allow: ['shell-exec(npm test*)', 'file-write(src/**)'] });
    expect(engine.check(shell, { command: 'npm test' }).behavior).toBe('allow');
    expect(engine.check(shell, { command: 'npm publish' }).behavior).toBe('ask');
    expect(engine.check(write, { path: 'src/a/b.ts' }).behavior).toBe('allow');
    expect(engine.check(write, { path: 'package.json' }).behavior).toBe('ask');
  });

  it('matches command rules across paths and flags', () => {
    const engine = new PermissionEngine({ allow: ['shell-exec(node*)'] });
    expect(engine.check(shell, { command: 'node C:\\Users\\me\\tmp\\fib.js' }).behavior).toBe(
      'allow'
    );
    expect(engine.check(shell, { command: 'node /tmp/fib.js --flag' }).behavior).toBe('allow');
    expect(engine.check(shell, { command: 'rm node' }).behavior).toBe('ask');
  });

  it('suggests a prefix rule for commands', () => {
    const decision = new PermissionEngine().check(shell, { command: 'npm run build --prod' });
    expect(decision).toMatchObject({ behavior: 'ask', suggestedRule: 'shell-exec(npm run*)' });
  });
});

describe('auto-mode reviewer', () => {
  const request = (command: string) => ({
    tool: shell,
    input: { command },
    description: `Run: ${command}`,
    task: 'fix the failing test',
    cwd: '/p',
  });

  it('reads a verdict out of the reply', () => {
    expect(parseVerdict('{"decision": "allow", "reason": "runs tests"}')).toEqual({
      allow: true,
      reason: 'runs tests',
    });
    expect(parseVerdict('Sure! {"decision":"ASK","reason":"pushes"} done')).toEqual({
      allow: false,
      reason: 'pushes',
    });
    expect(parseVerdict('{"decision": "maybe"}')).toBeUndefined();
    expect(parseVerdict('no json here')).toBeUndefined();
  });

  it('allows routine calls, remembers them, and sends the request as context', async () => {
    const provider = new MockProvider([
      [text('{"decision":"allow","reason":"runs tests"}'), done()],
    ]);
    const review = createAutoReviewer({ provider, model: () => 'fast' });
    expect(await review(request('npm test'))).toEqual({ allow: true, reason: 'runs tests' });
    expect(provider.requests[0]).toMatchObject({ model: 'fast', think: false });
    expect(provider.requests[0].messages[1].content).toContain(
      "User's request: fix the failing test"
    );
    // The same call again is not reviewed a second time.
    expect(await review(request('npm test'))).toMatchObject({ allow: true });
    expect(provider.requests).toHaveLength(1);
  });

  it('asks the user when the reviewer fails or gives no clear answer', async () => {
    const failing = createAutoReviewer({
      provider: new MockProvider([new Error('server down')]),
      model: () => 'fast',
    });
    expect((await failing(request('git push'))).allow).toBe(false);
    const unclear = createAutoReviewer({
      provider: new MockProvider([[text('I think it is fine'), done()]]),
      model: () => 'fast',
    });
    expect(await unclear(request('git push'))).toEqual({
      allow: false,
      reason: 'the reviewer gave no clear answer',
    });
  });
});
