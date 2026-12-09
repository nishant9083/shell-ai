import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FactStore, bm25, formatFacts } from '../memory/facts.js';
import { appendProjectInstruction, discoverInstructions } from '../context/instructions.js';
import { SessionStore } from '../session/store.js';
import {
  buildSystemPrompt,
  parseParameterSize,
  selectProfile,
  withTurnContext,
} from '../prompts/builder.js';
import { EnvironmentInfo } from '../context/environment.js';

import { makeTool } from './helpers.js';

let tmp: string;
const prevHome = process.env.SHELL_AI_HOME;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-ai-p2-'));
  process.env.SHELL_AI_HOME = path.join(tmp, 'home');
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.SHELL_AI_HOME;
  else process.env.SHELL_AI_HOME = prevHome;
  await fs.remove(tmp);
});

const store = () =>
  new FactStore({ userDir: path.join(tmp, 'user'), projectDir: path.join(tmp, 'project') });

describe('FactStore', () => {
  it('adds, persists and lists facts by scope', () => {
    const s = store();
    expect(s.add({ content: 'Run tests with npm test', category: 'command' }).ok).toBe(true);
    expect(
      s.add({ content: 'Prefers tabs over spaces', scope: 'user', category: 'preference' }).ok
    ).toBe(true);

    const reloaded = store();
    expect(reloaded.list('project').map(f => f.content)).toEqual(['Run tests with npm test']);
    expect(reloaded.list('user').map(f => f.content)).toEqual(['Prefers tabs over spaces']);
  });

  it('merges near-duplicates instead of adding them twice', () => {
    const s = store();
    s.add({ content: 'The build command is npm run build' });
    const second = s.add({ content: 'the build command is: npm run build' });
    expect(second).toMatchObject({ ok: true, duplicate: true });
    expect(s.list()).toHaveLength(1);
  });

  it('refuses to store secrets', () => {
    const result = store().add({ content: 'my token is ghp_abcdefghijklmnopqrstuvwxyz0123456789' });
    expect(result.ok).toBe(false);
  });

  it('ranks facts by relevance with BM25', () => {
    const s = store();
    s.add({ content: 'Database migrations live in db/migrations and run with knex' });
    s.add({ content: 'Frontend uses React with Vite' });
    s.add({ content: 'Deploys go through GitHub Actions' });
    expect(s.search('how do I run migrations?')[0].content).toContain('migrations');
  });

  it('returns everything when small, otherwise preferences plus relevant facts', () => {
    const s = store();
    s.add({ content: 'Always answer in British English', category: 'preference', scope: 'user' });
    for (let i = 0; i < 20; i++) s.add({ content: `Unrelated fact number ${i} about module${i}` });
    s.add({ content: 'Payment webhooks are verified in src/payments/webhook.ts' });

    const relevant = s.relevant('fix the payment webhook bug', 5);
    expect(relevant.some(f => f.category === 'preference')).toBe(true);
    expect(relevant.some(f => f.content.includes('webhook'))).toBe(true);
    expect(relevant.length).toBeLessThanOrEqual(5);
  });

  it('removes facts by id prefix', () => {
    const s = store();
    const added = s.add({ content: 'Temporary fact' });
    if (!added.ok) throw new Error('add failed');
    expect(s.remove(added.fact.id.slice(0, 4))?.content).toBe('Temporary fact');
    expect(s.list()).toHaveLength(0);
  });

  it('migrates v1 memory.json once', () => {
    const legacy = path.join(tmp, 'memory.json');
    fs.writeJsonSync(legacy, [
      { type: 'context', content: 'User likes concise answers' },
      { type: 'conversation', content: 'user: hi\nassistant: hello' },
    ]);
    const s = store();
    expect(s.migrateLegacy(legacy)).toBe(1);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(s.list('user')[0].source).toBe('migrated');
  });

  it('bm25 returns no hits for unrelated queries', () => {
    expect(bm25('kubernetes', ['react frontend', 'python scripts'])).toEqual([]);
  });

  it('formats facts for prompts', () => {
    const s = store();
    s.add({ content: 'Use pnpm', category: 'convention' });
    expect(formatFacts(s.list())).toBe('- [convention] Use pnpm');
  });
});

describe('instruction files', () => {
  it('loads user and project files from the git root down to cwd', () => {
    const root = path.join(tmp, 'repo');
    const sub = path.join(root, 'packages', 'api');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(process.env.SHELL_AI_HOME!, { recursive: true });
    fs.writeFileSync(path.join(process.env.SHELL_AI_HOME!, 'AGENTS.md'), 'user rule');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'root rule');
    fs.writeFileSync(path.join(sub, 'SHELLAI.md'), 'api rule');

    const found = discoverInstructions(sub);
    expect(found.map(f => f.content)).toEqual(['user rule', 'root rule', 'api rule']);
    expect(found.map(f => f.scope)).toEqual(['user', 'project', 'project']);
  });

  it('appends notes to the project AGENTS.md', () => {
    const root = path.join(tmp, 'repo2');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    appendProjectInstruction('Use pnpm, not npm', root);
    appendProjectInstruction('Tests need Docker running', root);
    const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    expect(text).toContain('- Use pnpm, not npm\n- Tests need Docker running\n');
  });
});

describe('prompt builder', () => {
  const env: EnvironmentInfo = {
    cwd: '/work/app',
    platform: 'linux',
    osName: 'Linux 6.1',
    shell: '/bin/sh',
    date: '2026-11-29',
    gitRoot: '/work/app',
    gitBranch: 'main',
    shells: [
      { name: 'bash', path: '/bin/bash', label: 'Bash' },
      { name: 'zsh', path: '/bin/zsh', label: 'Zsh' },
    ],
    commands: ['git', 'node'],
    tempDir: '/tmp/shell-ai/s1',
  };
  const tools = [makeTool('read_file', 'read'), makeTool('shell', 'exec')];

  it('selects a profile from model size and context window', () => {
    expect(parseParameterSize('8.9B')).toBe(8.9);
    expect(selectProfile({ parameterSize: '3B' }, 16384)).toBe('compact');
    expect(selectProfile({ parameterSize: '9B' }, 16384)).toBe('standard');
    expect(selectProfile({ parameterSize: '70B' }, 32768)).toBe('full');
    expect(selectProfile({ parameterSize: '70B' }, 4096)).toBe('compact');
    expect(selectProfile({}, 16384)).toBe('standard');
  });

  it('only mentions tools that exist and includes the environment', () => {
    const prompt = buildSystemPrompt({
      profile: 'standard',
      tools,
      env,
      mode: 'manual',
      instructions: [],
    });
    expect(prompt).toContain('Run commands with `shell`');
    expect(prompt).toContain('- bash: Bash (default)');
    expect(prompt).toContain('- zsh: Zsh');
    expect(prompt).toContain('/tmp/shell-ai/s1');
    expect(prompt).toContain('GIT_TERMINAL_PROMPT=0');
    expect(prompt).toContain('Available on PATH: git, node.');
    expect(prompt).not.toContain('memory_add');
    expect(prompt).not.toContain('web_fetch');
    expect(prompt).toContain('Working directory: /work/app');
    expect(prompt).toContain('branch main');
  });

  it('adds mode guidance and project instructions', () => {
    const prompt = buildSystemPrompt({
      profile: 'compact',
      tools,
      env,
      mode: 'plan',
      instructions: [
        { path: '/work/app/AGENTS.md', scope: 'project', content: 'Use pnpm.', truncated: false },
      ],
    });
    expect(prompt).toContain('plan mode');
    expect(prompt).toContain(
      '<instructions source="/work/app/AGENTS.md" scope="project">\nUse pnpm.'
    );
  });

  it('is deterministic for the same inputs (stable prefix for KV-cache reuse)', () => {
    const ctx = { profile: 'full' as const, tools, env, mode: 'manual' as const, instructions: [] };
    expect(buildSystemPrompt(ctx)).toBe(buildSystemPrompt(ctx));
  });

  it('lets a custom prompt replace the identity section only', () => {
    const prompt = buildSystemPrompt({
      profile: 'standard',
      tools,
      env,
      mode: 'manual',
      instructions: [],
      customBase: 'You are a pirate coder.',
    });
    expect(prompt.startsWith('You are a pirate coder.')).toBe(true);
    expect(prompt).toContain('# Environment');
  });

  it('attaches memories to the user message', () => {
    expect(withTurnContext('hi', '')).toBe('hi');
    expect(withTurnContext('fix it', '- [command] npm test')).toMatch(
      /^<memory>[\s\S]*npm test[\s\S]*<\/memory>\n\nfix it$/
    );
  });
});

describe('SessionStore', () => {
  it('appends, resets and replays a session; lists by recency', () => {
    const sessions = new SessionStore(path.join(tmp, 'sessions'));
    const s = sessions.create('qwen3');
    s.append([
      { role: 'user', content: 'Refactor the auth module' },
      { role: 'assistant', content: 'Done.' },
    ]);
    s.reset([{ role: 'user', content: '<conversation_summary>…</conversation_summary>' }]);
    s.append([{ role: 'user', content: 'next' }]);

    const loaded = sessions.load(s.id.slice(0, 12))!;
    expect(loaded.messages.map(m => m.content)).toEqual([
      '<conversation_summary>…</conversation_summary>',
      'next',
    ]);
    expect(sessions.list()[0]).toMatchObject({
      id: s.id,
      title: 'Refactor the auth module',
      model: 'qwen3',
    });
    expect(sessions.latest()?.id).toBe(s.id);
  });

  it('leaves images out of the saved transcript, with a note in their place', () => {
    const sessions = new SessionStore(path.join(tmp, 'sessions-img'));
    const s = sessions.create('m');
    s.append([
      {
        role: 'tool',
        toolCallId: 'a',
        toolName: 'read_file',
        content: 'Image a.png',
        images: ['data:image/png;base64,AAAA'],
      },
    ]);

    const [message] = sessions.load(s.id)!.messages as any[];
    expect(message.images).toBeUndefined();
    expect(message.content).toContain('not kept in the saved session');
  });

  it('survives a torn final line after a crash', () => {
    const dir = path.join(tmp, 'sessions2');
    const sessions = new SessionStore(dir);
    const s = sessions.create('m');
    s.append([{ role: 'user', content: 'hello' }]);
    fs.appendFileSync(path.join(dir, `${s.id}.jsonl`), '{"type":"message","mess');
    expect(sessions.load(s.id)!.messages).toHaveLength(1);
  });

  it('does not list empty sessions', () => {
    const sessions = new SessionStore(path.join(tmp, 'sessions3'));
    sessions.create('m');
    expect(sessions.list()).toEqual([]);
  });
});
