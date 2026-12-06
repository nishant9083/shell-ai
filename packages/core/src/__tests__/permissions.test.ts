import { describe, expect, it } from 'vitest';

import { PermissionEngine, isDestructiveCommand, parseRule } from '../permissions/engine.js';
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
    expect(parseRule('shell-exec(npm test*)')).toEqual({ tool: 'shell-exec', pattern: 'npm test*' });
    expect(parseRule('web-search')).toEqual({ tool: 'web-search', pattern: undefined });
  });
});

describe('isDestructiveCommand', () => {
  it.each(['rm -rf /', 'sudo rm -rf ~', 'mkfs.ext4 /dev/sda1', 'echo x && shutdown -h now', 'format c:'])(
    'blocks %s',
    cmd => expect(isDestructiveCommand(cmd)).toBe(true)
  );

  it.each([
    'rm -rf ./build',
    'rm -rf /tmp/shell-ai-test',
    'git commit -m "fix shutdown handling"',
    'grep -r reboot docs/',
    'npm run format',
  ])('allows %s', cmd => expect(isDestructiveCommand(cmd)).toBe(false));
});

describe('PermissionEngine', () => {
  it('allows reads and asks for writes and exec by default', () => {
    const engine = new PermissionEngine();
    expect(engine.check(read, { path: 'a' }).behavior).toBe('allow');
    expect(engine.check(write, { path: 'a' }).behavior).toBe('ask');
    expect(engine.check(shell, { command: 'ls' }).behavior).toBe('ask');
  });

  it('acceptEdits allows writes but still asks for exec', () => {
    const engine = new PermissionEngine({ mode: 'acceptEdits' });
    expect(engine.check(write, { path: 'a' }).behavior).toBe('allow');
    expect(engine.check(shell, { command: 'ls' }).behavior).toBe('ask');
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
    expect(engine.check(shell, { command: 'node C:\\Users\\me\\tmp\\fib.js' }).behavior).toBe('allow');
    expect(engine.check(shell, { command: 'node /tmp/fib.js --flag' }).behavior).toBe('allow');
    expect(engine.check(shell, { command: 'rm node' }).behavior).toBe('ask');
  });

  it('suggests a prefix rule for commands', () => {
    const decision = new PermissionEngine().check(shell, { command: 'npm run build --prod' });
    expect(decision).toMatchObject({ behavior: 'ask', suggestedRule: 'shell-exec(npm run*)' });
  });
});
