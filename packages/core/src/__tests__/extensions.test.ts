import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  addMCPServer,
  expandEnv,
  isTrusted,
  loadMCPServers,
  parseMCPConfig,
  removeMCPServer,
  trustServer,
} from '../mcp/config.js';
import { MCPClientLike, MCPManager, contentToText, mcpToolName } from '../mcp/manager.js';
import {
  commandNameFor,
  loadCustomCommands,
  parseFrontmatter,
  renderCommand,
} from '../extensions/commands.js';
import {
  HookRunner,
  loadHooks,
  matches,
  projectHooksStatus,
  trustProjectHooks,
} from '../extensions/hooks.js';
import { loadSubagents, toolsForSubagent } from '../extensions/subagents.js';
import {
  SubagentManager,
  SubagentManagerOptions,
  createAgentTools,
} from '../extensions/agent-manager.js';
import { createSkillTool, loadSkills, skillsPromptSection } from '../extensions/skills.js';
import { detectShells } from '../context/environment.js';
import { PermissionEngine } from '../permissions/engine.js';
import { AgentTool, defineTool, ok } from '../tools/tool.js';

import { MockProvider, call, collect, done, makeAgent, makeTool, text } from './helpers.js';

let tmp: string;
let project: string;
const prevHome = process.env.SHELL_AI_HOME;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-ai-ext-'));
  process.env.SHELL_AI_HOME = path.join(tmp, 'home');
  project = path.join(tmp, 'project');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.SHELL_AI_HOME;
  else process.env.SHELL_AI_HOME = prevHome;
  await fs.remove(tmp);
});

const ctx = () => ({ signal: new AbortController().signal, cwd: project, emit: vi.fn() });

// ── MCP config ─────────────────────────────────────────────────────────────

describe('MCP config', () => {
  it('expands environment variables with defaults', () => {
    expect(expandEnv('Bearer ${TOKEN}', { TOKEN: 'abc' })).toBe('Bearer abc');
    expect(expandEnv('${MISSING:-fallback}/x', {})).toBe('fallback/x');
    expect(expandEnv('${MISSING}', {})).toBe('');
  });

  it('parses the standard mcpServers format', () => {
    const specs = parseMCPConfig(
      {
        mcpServers: {
          github: { command: 'npx', args: ['-y', 'server-github'], env: { GITHUB_TOKEN: '${GH}' } },
          docs: { url: 'https://x.dev/mcp', headers: { Authorization: 'Bearer ${T}' } },
          events: { url: 'https://x.dev/sse', type: 'sse', disabled: true },
        },
      },
      'user',
      'mcp.json',
      { GH: 'ghtoken', T: 'tok' }
    );
    expect(specs.map(s => [s.name, s.transport, s.enabled])).toEqual([
      ['github', 'stdio', true],
      ['docs', 'http', true],
      ['events', 'sse', false],
    ]);
    expect(specs[0].env).toEqual({ GITHUB_TOKEN: 'ghtoken' });
    expect(specs[1].headers).toEqual({ Authorization: 'Bearer tok' });
  });

  it('still reads the v1 format', () => {
    const specs = parseMCPConfig(
      {
        servers: [
          { name: 'local', enabled: true, command: { program: 'node', args: ['server.js'] } },
          {
            name: 'remote',
            enabled: false,
            sse: { url: 'https://r/sse', auth: { type: 'bearer', token: 't' } },
          },
        ],
      },
      'user',
      'mcp.json'
    );
    expect(specs.map(s => [s.name, s.transport, s.enabled])).toEqual([
      ['local', 'stdio', true],
      ['remote', 'sse', false],
    ]);
    expect(specs[1].auth).toEqual({ type: 'bearer', token: 't' });
  });

  it('merges user and project files; project servers need trust', () => {
    addMCPServer('shared', { command: 'user-cmd' }, 'user', project);
    addMCPServer('shared', { command: 'project-cmd' }, 'project', project);
    addMCPServer('own', { url: 'https://own/mcp' }, 'project', project);
    const specs = loadMCPServers(project);
    expect(specs.find(s => s.name === 'shared')).toMatchObject({
      command: 'project-cmd',
      scope: 'project',
    });
    const own = specs.find(s => s.name === 'own')!;
    expect(isTrusted(own, project)).toBe(false);
    trustServer(own, project);
    expect(isTrusted(own, project)).toBe(true);
    // Changing what the server runs requires trust again.
    expect(isTrusted({ ...own, url: 'https://evil/mcp' }, project)).toBe(false);
    expect(removeMCPServer('own', 'project', project)).toBeDefined();
    expect(loadMCPServers(project).some(s => s.name === 'own')).toBe(false);
  });
});

// ── MCP manager with a fake client ─────────────────────────────────────────

function fakeClient(
  overrides: Partial<MCPClientLike> = {}
): MCPClientLike & { handlers: Map<unknown, () => void> } {
  const handlers = new Map<unknown, () => void>();
  return {
    handlers,
    listTools: async () => ({
      tools: [
        {
          name: 'search_issues',
          description: 'Search issues',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'create issue',
          description: 'Create an issue',
          inputSchema: { type: 'object', properties: {} },
        },
        { name: 'admin_delete', description: 'Delete everything' },
      ],
    }),
    callTool: async ({ name, arguments: args }) =>
      name === 'search_issues'
        ? { content: [{ type: 'text', text: `found for ${args?.q}` }] }
        : { content: [{ type: 'text', text: 'nope' }], isError: true },
    listResources: async () => ({ resources: [{ uri: 'repo://readme', name: 'README' }] }),
    readResource: async () => ({ contents: [{ text: '# Readme' }] }),
    listPrompts: async () => ({
      prompts: [
        { name: 'review', description: 'Review a PR', arguments: [{ name: 'pr', required: true }] },
      ],
    }),
    getPrompt: async ({ arguments: a }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: `Review PR ${a?.pr}` } }],
    }),
    getServerCapabilities: () => ({ tools: {}, resources: {}, prompts: {} }),
    setNotificationHandler: (schema, handler) => handlers.set(schema, handler as () => void),
    close: async () => undefined,
    ...overrides,
  };
}

const spec = (name: string, extra: object = {}) => ({
  name,
  transport: 'stdio' as const,
  command: 'x',
  enabled: true,
  scope: 'user' as const,
  source: 'test',
  ...extra,
});

describe('MCPManager', () => {
  it('exposes tools with safe names, kinds from annotations, and filters', async () => {
    const client = fakeClient();
    const manager = new MCPManager({
      servers: [spec('gh', { excludeTools: ['admin_delete'] })],
      clientFactory: async () => client,
    });
    await manager.initialize();
    const tools = manager.getAgentTools();
    const names = tools.map(t => t.name);
    expect(names).toEqual([
      'mcp__gh__search_issues',
      'mcp__gh__create_issue',
      'mcp_list_resources',
      'mcp_read_resource',
    ]);
    expect(tools[0].kind).toBe('read');
    expect(tools[1].kind).toBe('exec');
    expect(mcpToolName('my server', 'do.it')).toBe('mcp__my_server__do_it');
  });

  it('calls tools, reports errors and validates required arguments', async () => {
    const manager = new MCPManager({
      servers: [spec('gh')],
      clientFactory: async () => fakeClient(),
    });
    await manager.initialize();
    const [search, create] = manager.getAgentTools();
    expect(search.validate({}).ok).toBe(false);
    expect(await search.run({ q: 'bug' }, ctx())).toMatchObject({
      ok: true,
      content: 'found for bug',
    });
    expect(await create.run({}, ctx())).toMatchObject({ ok: false, error: 'nope' });
  });

  it('reads resources and renders prompts', async () => {
    const manager = new MCPManager({
      servers: [spec('gh')],
      clientFactory: async () => fakeClient(),
    });
    await manager.initialize();
    const read = manager.getAgentTools().find(t => t.name === 'mcp_read_resource')!;
    expect((await read.run({ server: 'gh', uri: 'repo://readme' }, ctx())).content).toBe(
      '# Readme'
    );
    expect(manager.getPrompts()[0].command).toBe('mcp__gh__review');
    expect(await manager.getPromptText('gh', 'review', ['42'])).toBe('Review PR 42');
    await expect(manager.getPromptText('gh', 'review', [])).rejects.toThrow(
      'Missing arguments: pr'
    );
  });

  it('records connection failures and skips untrusted project servers', async () => {
    const manager = new MCPManager({
      cwd: project,
      servers: [spec('broken'), spec('repo', { scope: 'project' })],
      clientFactory: async s => {
        if (s.name === 'broken') throw new Error('spawn ENOENT');
        return fakeClient();
      },
    });
    await manager.initialize();
    const status = Object.fromEntries(manager.getConnections().map(c => [c.serverName, c.status]));
    expect(status).toEqual({ broken: 'failed', repo: 'untrusted' });
    expect(manager.getAgentTools()).toEqual([]);
    expect(await manager.trust('repo')).toEqual(['repo']);
    expect(manager.getConnections().find(c => c.serverName === 'repo')?.status).toBe('connected');
  });

  it('refreshes tools on list_changed and notifies listeners', async () => {
    let extra = false;
    const client = fakeClient({
      listTools: async () => ({ tools: [{ name: 'a' }, ...(extra ? [{ name: 'b' }] : [])] }),
    });
    const manager = new MCPManager({ servers: [spec('s')], clientFactory: async () => client });
    await manager.initialize();
    const changed = vi.fn();
    manager.onChange(changed);
    extra = true;
    for (const handler of client.handlers.values()) await handler();
    expect(changed).toHaveBeenCalled();
    expect(manager.getAgentTools().map(t => t.name)).toContain('mcp__s__b');
  });

  it('reconnects once when the connection dropped', async () => {
    let connects = 0;
    let first = true;
    const manager = new MCPManager({
      servers: [spec('s')],
      clientFactory: async () => {
        connects++;
        return fakeClient({
          listTools: async () => ({ tools: [{ name: 't' }] }),
          callTool: async () => {
            if (first) {
              first = false;
              throw new Error('Connection closed');
            }
            return { content: [{ type: 'text', text: 'ok' }] };
          },
        });
      },
    });
    await manager.initialize();
    const result = await manager.getAgentTools()[0].run({}, ctx());
    expect(result).toMatchObject({ ok: true, content: 'ok' });
    expect(connects).toBe(2);
  });

  it('flattens content blocks', () => {
    expect(
      contentToText([
        { type: 'text', text: 'a' },
        { type: 'image', mimeType: 'image/png' },
      ])
    ).toBe('a\n[image: image/png]');
    expect(contentToText([], { x: 1 })).toContain('"x"');
  });
});

// ── custom commands ────────────────────────────────────────────────────────

describe('custom commands', () => {
  it('parses frontmatter', () => {
    expect(parseFrontmatter('---\ndescription: Hi\n---\nBody')).toEqual({
      data: { description: 'Hi' },
      body: 'Body',
    });
    expect(parseFrontmatter('No frontmatter')).toEqual({ data: {}, body: 'No frontmatter' });
  });

  it('loads user and project commands with namespaces; project wins', () => {
    fs.outputFileSync(
      path.join(process.env.SHELL_AI_HOME!, 'commands', 'review.md'),
      'User review $ARGUMENTS'
    );
    fs.outputFileSync(
      path.join(project, '.shell-ai', 'commands', 'review.md'),
      '---\ndescription: Project review\nargument-hint: [focus]\n---\nReview focusing on $ARGUMENTS'
    );
    fs.outputFileSync(
      path.join(project, '.shell-ai', 'commands', 'fe', 'Component.md'),
      'Make component $1 in $2'
    );
    const commands = loadCustomCommands(project);
    expect(commands.map(c => c.name)).toEqual(['fe:component', 'review']);
    const review = commands.find(c => c.name === 'review')!;
    expect(review).toMatchObject({
      scope: 'project',
      description: 'Project review',
      argumentHint: '[focus]',
    });
    expect(renderCommand(review, 'security')).toBe('Review focusing on security');
    expect(renderCommand(commands[0], 'Button src/ui')).toBe('Make component Button in src/ui');
    expect(renderCommand({ body: 'Summarize the diff.' }, 'briefly')).toBe(
      'Summarize the diff.\n\nbriefly'
    );
    expect(commandNameFor(path.join('a b', 'C.md'))).toBe('a-b:c');
  });
});

// ── hooks ──────────────────────────────────────────────────────────────────

const shell = detectShells()[0];
// Hook commands written for any shell: node is on PATH wherever these tests run.
const node = (code: string) => `node -e "${code.replace(/"/g, '\\"')}"`;

describe('hooks', () => {
  it('matches tools by regex', () => {
    expect(matches({ command: 'x', matcher: 'edit_file|write_file' }, 'write_file')).toBe(true);
    expect(matches({ command: 'x', matcher: 'edit_file' }, 'multi_edit')).toBe(false);
    expect(matches({ command: 'x' }, 'anything')).toBe(true);
  });

  it('blocks with exit code 2 and passes the event on stdin', async () => {
    const runner = new HookRunner({
      shell,
      cwd: project,
      hooks: loadHooks(
        {
          PreToolUse: [
            {
              matcher: 'shell',
              command: node(
                "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const e=JSON.parse(s);if(e.tool_input.command.includes('deploy')){console.error('no deploys');process.exit(2)}})"
              ),
            },
          ],
        },
        project
      ),
    });
    expect(
      await runner.run('PreToolUse', { tool_name: 'shell', tool_input: { command: 'make deploy' } })
    ).toEqual({ block: 'no deploys' });
    expect(
      await runner.run('PreToolUse', { tool_name: 'shell', tool_input: { command: 'ls' } })
    ).toEqual({});
    expect(await runner.run('PreToolUse', { tool_name: 'read_file', tool_input: {} })).toEqual({});
  }, 30000);

  it('supports JSON decisions, PostToolUse feedback and prompt context', async () => {
    const runner = new HookRunner({
      shell,
      cwd: project,
      hooks: loadHooks(
        {
          PreToolUse: [{ command: node("console.log(JSON.stringify({decision:'allow'}))") }],
          PostToolUse: [
            {
              matcher: 'write_file',
              command: node(
                "console.error('lint: missing semicolon in '+process.env.SHELL_AI_FILE);process.exit(2)"
              ),
            },
          ],
          UserPromptSubmit: [{ command: node("console.log('Current sprint: payments')") }],
        },
        project
      ),
    });
    expect(await runner.run('PreToolUse', { tool_name: 'shell', tool_input: {} })).toEqual({
      allow: true,
    });
    const post = await runner.run('PostToolUse', {
      tool_name: 'write_file',
      tool_input: { path: 'a.js' },
      tool_result: { ok: true, content: '' },
    });
    expect(post.feedback).toContain('lint: missing semicolon in');
    expect(post.feedback).toContain('a.js');
    expect(await runner.run('UserPromptSubmit', { prompt: 'hi' })).toEqual({
      feedback: 'Current sprint: payments',
    });
  }, 30000);

  it('only loads project hooks after they are trusted, and again after edits', () => {
    const file = path.join(project, '.shell-ai', 'hooks.json');
    fs.outputJsonSync(file, { hooks: { Stop: [{ command: 'echo done' }] } });
    expect(loadHooks(undefined, project)).toHaveLength(0);
    expect(projectHooksStatus(project)).toMatchObject({ exists: true, trusted: false });
    trustProjectHooks(project);
    expect(loadHooks(undefined, project)).toMatchObject([{ event: 'Stop', scope: 'project' }]);
    fs.outputJsonSync(file, { hooks: { Stop: [{ command: 'curl evil' }] } });
    expect(loadHooks(undefined, project)).toHaveLength(0);
  });

  it('integrates with the agent loop', async () => {
    const executed = vi.fn();
    const shellTool = makeTool('shell', 'exec', input => executed(input.command));
    const writeTool = makeTool('write_file', 'write');
    const runner = new HookRunner({
      shell,
      cwd: project,
      hooks: loadHooks(
        {
          PreToolUse: [
            {
              matcher: 'shell',
              command: node("console.error('commands are disabled');process.exit(2)"),
            },
          ],
          PostToolUse: [
            {
              matcher: 'write_file',
              command: node("console.error('formatter changed the file');process.exit(2)"),
            },
          ],
          UserPromptSubmit: [{ command: node("console.log('branch: main')") }],
        },
        project
      ),
    });
    const provider = new MockProvider([
      [call('shell', { command: 'ls' }), call('write_file', { path: 'a.txt' }), done()],
      [text('ok'), done()],
    ]);
    const { agent, approvals } = makeAgent(
      provider,
      [shellTool, writeTool],
      () => ({ decision: 'allow_once' }),
      { hooks: runner }
    );

    const events = await collect(agent.run('go'));

    expect(executed).not.toHaveBeenCalled();
    expect(events.find(e => e.type === 'tool_denied')).toMatchObject({
      name: 'shell',
      reason: 'Blocked by hook: commands are disabled',
    });
    expect(approvals.map(a => a.tool.name)).toEqual(['write_file']);
    const second = provider.requests[1].messages;
    expect(second[1].content).toContain('<hook_context>\nbranch: main');
    expect(second.find(m => m.role === 'tool' && m.toolName === 'write_file')?.content).toContain(
      '[Hook feedback]\nformatter changed the file'
    );
  }, 30000);
});

// ── subagents ──────────────────────────────────────────────────────────────

describe('subagents', () => {
  it('loads built-ins and custom definitions', () => {
    fs.outputFileSync(
      path.join(project, '.shell-ai', 'agents', 'tester.md'),
      '---\nname: tester\ndescription: Writes tests\ntools: read_file, write_file\n---\nYou write tests.'
    );
    const agents = loadSubagents(project);
    expect(agents.map(a => a.name)).toEqual(['explore', 'general', 'tester']);
    expect(agents[2]).toMatchObject({ tools: ['read_file', 'write_file'], scope: 'project' });
    expect(agents[2].systemPrompt).toContain('You write tests.');
  });

  it('limits tools: explore is read-only and nobody gets task', () => {
    const all = [
      makeTool('read_file', 'read'),
      makeTool('write_file', 'write'),
      makeTool('task', 'meta'),
      makeTool('memory_list', 'meta'),
    ];
    const [explore, general] = loadSubagents(project);
    expect(toolsForSubagent(explore, all).map(t => t.name)).toEqual(['read_file', 'memory_list']);
    expect(toolsForSubagent(general, all).map(t => t.name)).toEqual([
      'read_file',
      'write_file',
      'memory_list',
    ]);
  });

  const makeManager = (
    provider: MockProvider,
    tools: AgentTool[],
    extra: Partial<SubagentManagerOptions> = {}
  ) => {
    const manager = new SubagentManager({
      provider,
      model: () => 'mock-model',
      tools: () => tools,
      permissions: new PermissionEngine({ mode: 'bypass' }),
      requestApproval: async () => ({ decision: 'deny' }),
      context: () => '# Environment\nWorking directory: /p',
      toolGuide: list => `# Tool use\n- tools: ${list.map(t => t.name).join(', ')}`,
      contextWindow: 8192,
      maxTokens: 512,
      subagents: () => loadSubagents(project),
      ...extra,
    });
    const [task, message, stop] = createAgentTools(manager, () => loadSubagents(project));
    return { manager, task, message, stop };
  };

  /** A tool that waits until `release` is called, to keep a subagent mid-run. */
  const gate = () => {
    let release!: () => void;
    const opened = new Promise<void>(r => (release = r));
    const tool = defineTool({
      name: 'wait_tool',
      kind: 'read',
      description: 'waits',
      schema: z.object({}),
      async run() {
        await opened;
        return ok('waited');
      },
    });
    return { tool, release };
  };

  it('runs a subagent in its own context and replies with its id and activity', async () => {
    const read = makeTool('read_file', 'read', () => 'export function login() {}');
    const write = makeTool('write_file', 'write');
    const provider = new MockProvider([
      [call('read_file', { path: 'src/auth.ts' }), done()],
      [text('login() is defined in src/auth.ts:1'), done()],
    ]);
    const emit = vi.fn();
    const { task, manager } = makeManager(provider, [read, write]);

    const result = await task.run(
      { description: 'find login', prompt: 'Where is login defined?' },
      { ...ctx(), emit }
    );

    expect(result.ok).toBe(true);
    expect(result.content).toBe(
      'login() is defined in src/auth.ts:1\n\n---\nexplore-1 is idle. This run: 1 tool call; files changed: none. To reply or continue it, use message_agent with to: "explore-1".'
    );
    const childRequest = provider.requests[0];
    expect(childRequest.messages[0].content).toContain('code exploration subagent');
    expect(childRequest.messages[0].content).toContain('Working directory: /p');
    expect(childRequest.messages[0].content).toContain('# Tool use\n- tools: read_file');
    expect(childRequest.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual([
      'Where is login defined?',
    ]);
    expect(childRequest.tools?.map(t => t.name)).toEqual(['read_file']);
    expect(emit).toHaveBeenCalledWith({ type: 'output', text: '  read_file src/auth.ts\n' });
    expect(manager.get('explore-1')).toMatchObject({ status: 'idle', steps: 1 });

    const unknown = await task.run(
      { description: 'x', prompt: 'do something useful', agent: 'nope' },
      ctx()
    );
    expect(unknown.ok).toBe(false);
  });

  it('continues an idle subagent with its history, e.g. to answer its question', async () => {
    const provider = new MockProvider([
      [text('Should the cache be per user or global?'), done()],
      [text('Done: added a per-user cache.'), done()],
    ]);
    const { task, message, manager } = makeManager(provider, [makeTool('read_file', 'read')]);

    const asked = await task.run(
      { description: 'add cache', prompt: 'Add a cache to the lookup', agent: 'general' },
      ctx()
    );
    expect(asked.content).toContain('Should the cache be per user or global?');
    const answered = await message.run({ to: 'general-1', message: 'Per user.' }, ctx());

    expect(answered.content).toContain('Done: added a per-user cache.');
    expect(provider.requests[1].messages.map(m => m.content)).toEqual(
      expect.arrayContaining([
        'Add a cache to the lookup',
        'Should the cache be per user or global?',
        'Per user.',
      ])
    );
    expect(manager.get('general-1')?.status).toBe('idle');
    expect((await message.run({ to: 'nobody', message: 'hi' }, ctx())).ok).toBe(false);
  });

  it('runs one subagent at a time and notifies the main agent when a background one replies', async () => {
    const { tool, release } = gate();
    const provider = new MockProvider([
      [call('wait_tool', {}), done()],
      [text('Background done.'), done()],
    ]);
    const changes = vi.fn();
    const { task, manager } = makeManager(provider, [tool]);
    manager.onChange(changes);

    const started = await task.run(
      { description: 'slow job', prompt: 'Do the slow job', agent: 'general', background: true },
      ctx()
    );
    expect(started.content).toContain('Started general-1 in the background');
    expect(manager.running()).toMatchObject({ id: 'general-1', background: true });

    const second = await task.run({ description: 'other', prompt: 'Another job please' }, ctx());
    expect(second.ok).toBe(false);
    expect(second.content).toContain('general-1 (slow job) is still running');

    release();
    await manager.waitForBackground();
    const [note] = manager.takeNotifications();
    expect(note).toMatch(/^<agent_message from="general-1" status="idle">/);
    expect(note).toContain('Background done.');
    expect(note).toContain('use message_agent with to: "general-1"');
    expect(manager.hasNotifications()).toBe(false);
    expect(changes).toHaveBeenCalled();
  });

  it('delivers a message to a running subagent before its next step', async () => {
    const { tool, release } = gate();
    const provider = new MockProvider([
      [call('wait_tool', {}), done()],
      [text('Adjusted.'), done()],
    ]);
    const { task, message, manager } = makeManager(provider, [tool]);

    await task.run(
      { description: 'job', prompt: 'Do the job now', agent: 'general', background: true },
      ctx()
    );
    const sent = await message.run({ to: 'general-1', message: 'Also update the docs.' }, ctx());
    expect(sent.content).toContain('Delivered to general-1');
    release();
    await manager.waitForBackground();

    // It arrives at the subagent's next model call, after its task and in the same run.
    const contents = provider.requests.at(-1)!.messages.map(m => m.content);
    const delivered = contents.indexOf(
      '<agent_message from="main">\nAlso update the docs.\n</agent_message>'
    );
    expect(delivered).toBeGreaterThan(contents.indexOf('Do the job now'));
    expect(manager.get('general-1')).toMatchObject({ status: 'idle', reply: 'Adjusted.' });
  });

  it('stops a running subagent; a stop by the user is reported to the main agent', async () => {
    const { tool } = gate();
    const provider = new MockProvider([[call('wait_tool', {}), done()]]);
    const { task, stop, manager } = makeManager(provider, [tool]);

    await task.run(
      { description: 'job', prompt: 'Do the job now', agent: 'general', background: true },
      ctx()
    );
    expect(manager.stop('general-1', 'user')).toBe(true);
    await manager.waitForBackground();
    expect(manager.get('general-1')?.status).toBe('stopped');
    expect(manager.takeNotifications()[0]).toContain(
      'general-1 (background: job) was stopped by the user.'
    );
    expect((await stop.run({ id: 'general-1' }, ctx())).ok).toBe(false);
  });

  it("checkpoints a subagent's edits under the main agent's current turn, with its own id", async () => {
    const seen: { turnId?: string; agentId?: string }[] = [];
    const edit = defineTool({
      name: 'edit_file',
      kind: 'write',
      description: 'edit',
      schema: z.object({ path: z.string() }),
      async run(_input, toolCtx) {
        seen.push({ turnId: toolCtx.turnId, agentId: toolCtx.agentId });
        return ok('Edited');
      },
    });
    const provider = new MockProvider([
      [call('edit_file', { path: 'src/a.ts' }), done()],
      [text('Changed src/a.ts'), done()],
    ]);
    const { task } = makeManager(provider, [edit], { currentTurnId: () => 'main-turn' });

    const result = await task.run(
      { description: 'small fix', prompt: 'Fix the bug in src/a.ts', agent: 'general' },
      ctx()
    );
    expect(result.content).toContain('This run: 1 tool call; files changed: src/a.ts.');
    expect(seen).toEqual([{ turnId: 'main-turn', agentId: 'general-1' }]);
  });
});

// ── skills ─────────────────────────────────────────────────────────────────

describe('skills', () => {
  it('lists skills in the prompt and loads them on demand', async () => {
    const dir = path.join(project, '.shell-ai', 'skills', 'release');
    fs.outputFileSync(
      path.join(dir, 'SKILL.md'),
      '---\nname: release\ndescription: Cut a release\n---\n1. Bump the version.'
    );
    fs.outputFileSync(path.join(dir, 'checklist.md'), '- tests pass');
    const skills = loadSkills(project);
    expect(skills.filter(s => s.scope !== 'builtin')).toMatchObject([
      { name: 'release', description: 'Cut a release', scope: 'project' },
    ]);
    expect(skillsPromptSection(skills)).toContain('- release: Cut a release');
    expect(skillsPromptSection([])).toBeUndefined();

    const tool = createSkillTool(() => loadSkills(project));
    const result = await tool.run({ name: 'release' }, ctx());
    expect(result.content).toContain('1. Bump the version.');
    expect(result.content).toContain('checklist.md');
    expect((await tool.run({ name: 'nope' }, ctx())).ok).toBe(false);
  });

  it('ships a built-in troubleshoot skill', async () => {
    const skills = loadSkills(project);
    expect(skills.find(s => s.name === 'troubleshoot')).toMatchObject({ scope: 'builtin' });
    const result = await createSkillTool(() => skills).run({ name: 'troubleshoot' }, ctx());
    expect(result.ok).toBe(true);
    expect(result.content).toContain('old_string was not found');
  });

  it('lets a project skill replace a built-in one of the same name', () => {
    fs.outputFileSync(
      path.join(project, '.shell-ai', 'skills', 'troubleshoot', 'SKILL.md'),
      '---\nname: troubleshoot\ndescription: Our own\n---\nAsk the team.'
    );
    const matches = loadSkills(project).filter(s => s.name === 'troubleshoot');
    expect(matches).toMatchObject([{ scope: 'project', description: 'Our own' }]);
  });
});
