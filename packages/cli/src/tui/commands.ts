import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import {
  AppConfig,
  ConfigManager,
  MCPManager,
  PERMISSION_MODES,
  PermissionMode,
  normalizePermissionMode,
  ProviderMessage,
  appendProjectInstruction,
  loadCustomCommands,
  loadSkills,
  loadSubagents,
  projectHooksFile,
  projectHooksStatus,
  renderCommand,
  discoverInstructions,
  logger,
  toolRegistry,
  which,
} from '@shell-ai/core';

import type { AgentAdapter } from '../cli/agent-adapter.js';

import { displayUserText } from './store.js';

/** Prompt sent by /init to generate the project's AGENTS.md. */
export const INIT_PROMPT = `Analyze this project and create an AGENTS.md file at the project root to guide AI coding agents working in it.

Investigate first: read the README, the package/build manifests, CI configuration, lint and formatter configs, and skim the main source and test directories.

Then write AGENTS.md (under 80 lines) covering:
- What the project is, in one or two sentences
- How to install dependencies, build, run, lint and test (exact commands)
- Code layout: the key directories and what lives where
- Conventions an agent must follow (style, naming, patterns, libraries to use or avoid)
- Gotchas: anything surprising that would trip up a newcomer

Only include facts you verified in the code. If an AGENTS.md already exists, improve it rather than replacing useful content.`;

export interface SessionStats {
  turns: number;
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  toolCalls: number;
  toolFailures: number;
  /** Sum of tokens/s over calls that reported it, for averaging. */
  tpsTotal: number;
  tpsSamples: number;
  startedAt: number;
}

export function emptyStats(): SessionStats {
  return {
    turns: 0,
    modelCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    toolCalls: 0,
    toolFailures: 0,
    tpsTotal: 0,
    tpsSamples: 0,
    startedAt: Date.now(),
  };
}

export interface CommandContext {
  adapter: AgentAdapter;
  configManager: ConfigManager;
  mcpManager: MCPManager;
  stats: () => SessionStats;
}

export type PickerKind = 'model' | 'session' | 'mode' | 'theme' | 'config';

export type Tone = 'info' | 'success' | 'warn' | 'error';

export type CommandResult =
  | { kind: 'text'; text: string; tone?: Tone; markdown?: boolean }
  | { kind: 'prompt'; prompt: string }
  | { kind: 'new' }
  | { kind: 'clear-screen' }
  | { kind: 'exit' }
  | { kind: 'mode'; mode: PermissionMode; text: string }
  | { kind: 'model'; model: string; text: string }
  | { kind: 'theme'; theme: string; text: string }
  | { kind: 'resumed'; text: string }
  | { kind: 'toggle'; setting: 'thinking' | 'verbose' }
  | { kind: 'picker'; picker: PickerKind }
  | { kind: 'screen'; screen: 'logs' };

export interface CommandSpec {
  name: string;
  args?: string;
  description: string;
  aliases?: string[];
  /** Shows a spinner while it runs. */
  slow?: boolean;
}

export const COMMANDS: CommandSpec[] = [
  { name: 'help', description: 'Commands and keyboard shortcuts', aliases: ['?'] },
  { name: 'new', description: 'Start a new conversation', aliases: ['reset'] },
  { name: 'clear', description: 'Clear the screen (the conversation continues)' },
  { name: 'model', args: '[name]', description: 'Pick or switch the model', slow: true },
  {
    name: 'mode',
    args: '[mode]',
    description: 'Permission mode: manual, auto, plan, bypass',
  },
  { name: 'plan', description: 'Toggle plan mode (read-only, then propose a plan)' },
  { name: 'undo', description: 'Revert the last turn’s file changes' },
  {
    name: 'compact',
    args: '[focus]',
    description: 'Summarize older turns to free up context',
    slow: true,
  },
  { name: 'context', description: 'What is using the context window' },
  { name: 'usage', description: 'Tokens, model calls and speed this session' },
  { name: 'memory', args: '[add|user|forget]', description: 'Saved memories' },
  { name: 'init', description: 'Have the agent write AGENTS.md for this project' },
  { name: 'sessions', description: 'Saved sessions for this project' },
  { name: 'resume', args: '[id]', description: 'Continue a saved session' },
  { name: 'copy', description: 'Copy the last answer to the clipboard' },
  { name: 'export', args: '[file]', description: 'Save this conversation as Markdown' },
  { name: 'tools', description: 'Tools the agent can use' },
  { name: 'permissions', args: '[allow|deny|remove <rule>]', description: 'Permission rules' },
  { name: 'config', args: '[key value]', description: 'View or change settings' },
  { name: 'theme', args: '[name]', description: 'Color theme' },
  { name: 'jobs', description: 'Background commands started by the agent' },
  { name: 'mcp', args: '[trust|reconnect]', description: 'MCP servers, tools and prompts' },
  { name: 'commands', description: 'Custom slash commands' },
  {
    name: 'agents',
    args: '[stop <id>]',
    description: 'Subagents: definitions and this session’s instances',
  },
  { name: 'skills', description: 'Skills the agent can load' },
  { name: 'hooks', args: '[trust|reload]', description: 'Hooks that run on agent events' },
  { name: 'doctor', description: 'Check the model server, model, shells and tools', slow: true },
  { name: 'info', description: 'Model, server, paths and session' },
  { name: 'logs', description: 'Log viewer' },
  { name: 'trace', description: 'Timing of model and tool calls in recent turns' },
  { name: 'prompt', description: 'Show the system prompt' },
  { name: 'thinking', description: 'Show or hide model thinking (Ctrl+T)' },
  { name: 'verbose', description: 'Show full tool output (Ctrl+O)' },
  { name: 'exit', description: 'Quit', aliases: ['quit'] },
];

export function findCommand(name: string): CommandSpec | undefined {
  const n = name.toLowerCase();
  return COMMANDS.find(c => c.name === n || c.aliases?.includes(n));
}

export const HELP_TEXT = `**Commands**
${COMMANDS.map(c => `- \`/${c.name}${c.args ? ` ${c.args}` : ''}\` ${c.description}`).join('\n')}

**Input**
- \`@path\` attach a file · \`!cmd\` run a shell command yourself · \`# note\` add to AGENTS.md
- Enter send · Ctrl+J, Alt+Enter or a trailing \`\\\` new line · ↑/↓ history
- Home/End, Ctrl+A/E line start/end · Alt+←/→ words · Ctrl+U/K/W delete · Ctrl+Y paste back

**Keys**
- Esc or Ctrl+C interrupts the agent · typing while it works queues your next message
- Shift+Tab cycles permission mode · Ctrl+O full tool output · Ctrl+T thinking · Ctrl+L redraw
- Ctrl+C twice (or Ctrl+D on an empty prompt) quits`;

export const THEMES = ['dark', 'light', 'high-contrast', 'mono'];

// ── helpers ───────────────────────────────────────────────────────────────

/** OSC 52 escape: lets the terminal set the clipboard (works over SSH too). */
export function osc52(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
}

function nativeClipboard(): { cmd: string; args: string[] } | undefined {
  if (process.platform === 'win32') {
    return { cmd: 'powershell', args: ['-NoProfile', '-Command', '$input | Set-Clipboard'] };
  }
  if (process.platform === 'darwin') return { cmd: 'pbcopy', args: [] };
  if (which('wl-copy')) return { cmd: 'wl-copy', args: [] };
  if (which('xclip')) return { cmd: 'xclip', args: ['-selection', 'clipboard'] };
  if (which('xsel')) return { cmd: 'xsel', args: ['--clipboard', '--input'] };
  return undefined;
}

export function copyToClipboard(text: string): Promise<boolean> {
  if (process.stdout.isTTY) process.stdout.write(osc52(text));
  const native = nativeClipboard();
  if (!native) return Promise.resolve(process.stdout.isTTY);
  return new Promise(resolve => {
    try {
      const child = spawn(native.cmd, native.args, {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      });
      child.on('error', () => resolve(process.stdout.isTTY));
      child.on('close', code => resolve(code === 0 || process.stdout.isTTY));
      child.stdin.end(text);
    } catch {
      resolve(process.stdout.isTTY);
    }
  });
}

/** Conversation as Markdown. */
export function conversationMarkdown(
  messages: ProviderMessage[],
  meta: { model: string; session: string }
): string {
  const lines = [
    `# Shell AI conversation`,
    '',
    `- Session: ${meta.session}`,
    `- Model: ${meta.model}`,
    `- Exported: ${new Date().toISOString()}`,
    '',
  ];
  const calls = new Map<string, string>();
  for (const m of messages) {
    if (m.role === 'user') lines.push('## You', '', displayUserText(m.content), '');
    else if (m.role === 'assistant') {
      if (m.content.trim()) lines.push('## Shell AI', '', m.content, '');
      for (const call of m.toolCalls ?? []) {
        calls.set(call.id, call.name);
        lines.push(
          `> Tool: \`${call.name}\` ${typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments)}`,
          ''
        );
      }
    } else if (m.role === 'tool') {
      const body =
        m.content.length > 2000 ? `${m.content.slice(0, 2000)}\n… (truncated)` : m.content;
      lines.push(
        `<details><summary>${calls.get(m.toolCallId) ?? m.toolName} result</summary>`,
        '',
        '```',
        body,
        '```',
        '',
        '</details>',
        ''
      );
    }
  }
  return lines.join('\n');
}

/** Settings editable with /config, with how to parse them. */
export const CONFIG_KEYS: Record<
  string,
  { type: 'string' | 'number' | 'boolean'; describe: string; live: boolean }
> = {
  currentModel: { type: 'string', describe: 'Model name', live: true },
  temperature: { type: 'number', describe: 'Sampling temperature (0-2)', live: true },
  maxTokens: { type: 'number', describe: 'Max tokens per response', live: true },
  contextWindow: { type: 'number', describe: 'Context window in tokens', live: true },
  think: { type: 'boolean', describe: 'Let reasoning models think', live: true },
  theme: { type: 'string', describe: 'Color theme', live: true },
  ollamaUrl: { type: 'string', describe: 'Model server URL', live: false },
  provider: { type: 'string', describe: 'ollama or openai-compat', live: false },
  systemPrompt: {
    type: 'string',
    describe: 'Custom identity prompt (empty = built-in)',
    live: true,
  },
};

export function parseConfigValue(
  key: string,
  raw: string
): { ok: true; value: unknown } | { ok: false; error: string } {
  const spec = CONFIG_KEYS[key];
  if (!spec)
    return {
      ok: false,
      error: `Unknown setting "${key}". Settings: ${Object.keys(CONFIG_KEYS).join(', ')}`,
    };
  if (spec.type === 'number') {
    const n = Number(raw);
    if (raw.trim() === '' || Number.isNaN(n))
      return { ok: false, error: `${key} must be a number` };
    if (key === 'temperature' && (n < 0 || n > 2))
      return { ok: false, error: 'temperature must be between 0 and 2' };
    if ((key === 'maxTokens' || key === 'contextWindow') && n < 256)
      return { ok: false, error: `${key} is too small` };
    return { ok: true, value: n };
  }
  if (spec.type === 'boolean') {
    if (/^(true|on|yes|1)$/i.test(raw)) return { ok: true, value: true };
    if (/^(false|off|no|0)$/i.test(raw)) return { ok: true, value: false };
    return { ok: false, error: `${key} must be true or false` };
  }
  if (key === 'provider' && !['ollama', 'openai-compat'].includes(raw)) {
    return { ok: false, error: 'provider must be ollama or openai-compat' };
  }
  if (key === 'theme' && !THEMES.includes(raw))
    return { ok: false, error: `theme must be one of: ${THEMES.join(', ')}` };
  return { ok: true, value: raw };
}

function formatConfigValue(config: AppConfig, key: string): string {
  const value = (config as unknown as Record<string, unknown>)[key];
  if (key === 'systemPrompt')
    return value ? `(custom, ${String(value).length} chars)` : '(built-in)';
  return value === undefined || value === '' ? '(default)' : String(value);
}

async function doctor(ctx: CommandContext): Promise<string> {
  const { adapter, configManager, mcpManager } = ctx;
  const config = configManager.getConfig();
  const ok = (s: string) => `- ✓ ${s}`;
  const bad = (s: string, hint: string) => `- ✗ ${s}\n  ${hint}`;
  const warn = (s: string, hint: string) => `- ⚠ ${s}\n  ${hint}`;
  const lines: string[] = [];

  const provider = adapter.getProvider();
  let version = '';
  if ((config.provider ?? 'ollama') === 'ollama') {
    try {
      const res = await fetch(`${config.ollamaUrl.replace(/\/$/, '')}/api/version`, {
        signal: AbortSignal.timeout(8000),
      });
      version = ((await res.json()) as { version?: string }).version ?? '';
    } catch {
      // reported below
    }
  }
  const connected = await provider.checkConnection();
  lines.push(
    connected
      ? ok(`Model server reachable at ${config.ollamaUrl}${version ? ` (Ollama ${version})` : ''}`)
      : bad(
          `Cannot reach ${config.ollamaUrl}`,
          'Start Ollama (`ollama serve`) or set the URL with --url or /config ollamaUrl.'
        )
  );

  if (connected) {
    try {
      const model = adapter.getAgent().getModel();
      const info = await adapter.getModelDetails(model);
      const caps = [
        info.capabilities.tools && 'tools',
        info.capabilities.thinking && 'thinking',
        info.capabilities.vision && 'vision',
      ]
        .filter(Boolean)
        .join(', ');
      lines.push(
        ok(
          `Model ${model}${info.parameterSize ? ` (${info.parameterSize})` : ''}: ${caps || 'no special capabilities'}`
        )
      );
      if (!info.capabilities.tools) {
        lines.push(
          warn(
            'Model has no native tool calling',
            'Shell AI falls back to a text protocol; a tool-capable model (e.g. qwen3) works better.'
          )
        );
      }
      const window = adapter.getAgent().getContextWindow();
      lines.push(
        ok(
          `Context window ${window} tokens${info.contextLength ? ` (model supports ${info.contextLength})` : ''}`
        )
      );
      const embedModel = config.models?.embed;
      if (embedModel) {
        try {
          const vectors = await provider.embed?.(embedModel, ['test']);
          lines.push(
            vectors?.[0]?.length
              ? ok(
                  `Embedding model ${embedModel} (${vectors[0].length} dimensions) for semantic_search`
                )
              : bad(`Embedding model ${embedModel} returned nothing`, 'Check the model name.')
          );
        } catch (error) {
          lines.push(
            bad(
              `Embedding model ${embedModel}: ${(error as Error).message}`,
              `Pull it with \`ollama pull ${embedModel}\` or change models.embed with /config.`
            )
          );
        }
      }
    } catch (error) {
      lines.push(
        bad(`Model problem: ${(error as Error).message}`, 'Pick another model with /model.')
      );
    }
  }

  const env = adapter.getEnvironment();
  lines.push(
    env.shells?.length
      ? ok(`Shells: ${env.shells.map(s => s.name).join(', ')} (default ${env.shells[0].name})`)
      : bad('No shell found', 'Commands cannot run. Check your PATH.')
  );
  lines.push(
    which('git')
      ? ok('git found')
      : warn(
          'git not found',
          'Version control features and checkpoints of git state are unavailable.'
        )
  );
  lines.push(
    which('rg')
      ? ok('ripgrep found (fast search)')
      : warn(
          'ripgrep not found',
          'Search uses the slower built-in engine. Install ripgrep for big repos.'
        )
  );

  try {
    const tmp = adapter.getTempDir();
    fs.accessSync(tmp, fs.constants.W_OK);
    lines.push(ok(`Scratch folder writable: ${tmp}`));
  } catch {
    lines.push(bad('Scratch folder is not writable', 'Check permissions on your temp directory.'));
  }

  const validation = configManager.validateConfig();
  lines.push(
    validation.valid
      ? ok('Configuration valid')
      : bad(
          `Configuration problems: ${validation.errors.join('; ')}`,
          `Edit ${configManager.getConfigPath()}.`
        )
  );

  const connections = mcpManager.getConnections();
  if (connections.length) {
    const down = connections.filter(c => !c.isConnected);
    lines.push(
      down.length
        ? warn(
            `MCP: ${down.length} of ${connections.length} servers disconnected`,
            'See /mcp and the log (/logs).'
          )
        : ok(`MCP: ${connections.length} servers connected`)
    );
  }
  lines.push(ok(`Log file: ${logger.getLogFilePath() ?? 'disabled'}`));
  return `**Doctor**\n${lines.join('\n')}`;
}

/** The /usage line for subagents, or nothing when none ran. */
function subagentUsage(adapter: AgentAdapter): string {
  const manager = adapter.getSubagents?.();
  if (!manager || manager.list().length === 0) return '';
  const { promptTokens, completionTokens } = manager.usage();
  return `\n- Subagents: ${manager.list().length} · ${promptTokens.toLocaleString()} in · ${completionTokens.toLocaleString()} out`;
}

function memoryCommand(ctx: CommandContext, args: string[]): CommandResult {
  const facts = ctx.adapter.getFacts();
  const [sub, ...rest] = args;
  const text = rest.join(' ').trim();
  switch (sub?.toLowerCase()) {
    case undefined:
    case '':
    case 'list': {
      const all = facts.list();
      if (all.length === 0) {
        return {
          kind: 'text',
          markdown: true,
          text: 'No saved memories yet. Add one with `/memory add <fact>`, or ask the agent to remember something.',
        };
      }
      return {
        kind: 'text',
        markdown: true,
        text: `**Saved memories (${all.length})**\n${all.map(f => `- \`${f.id}\` *${f.scope}/${f.category}* ${f.content}`).join('\n')}\n\nRemove one with \`/memory forget <id>\`.`,
      };
    }
    case 'add':
    case 'user': {
      if (!text) return { kind: 'text', text: `Usage: /memory ${sub} <fact>`, tone: 'warn' };
      const result = facts.add({
        content: text,
        scope: sub === 'user' ? 'user' : 'project',
        source: 'user',
      });
      if (!result.ok) return { kind: 'text', text: result.error, tone: 'error' };
      return {
        kind: 'text',
        tone: 'success',
        text: `${result.duplicate ? 'Updated' : 'Saved'} (${result.fact.scope}): ${result.fact.content}`,
      };
    }
    case 'forget':
    case 'delete': {
      if (!rest[0]) return { kind: 'text', text: 'Usage: /memory forget <id>', tone: 'warn' };
      const removed = facts.remove(rest[0]);
      return removed
        ? { kind: 'text', tone: 'success', text: `Forgot: ${removed.content}` }
        : { kind: 'text', tone: 'error', text: `No memory with id ${rest[0]}` };
    }
    default:
      return {
        kind: 'text',
        tone: 'warn',
        text: 'Usage: /memory [list] | add <fact> | user <fact> | forget <id>',
      };
  }
}

function permissionsCommand(ctx: CommandContext, args: string[]): CommandResult {
  const { adapter, configManager } = ctx;
  const engine = adapter.getAgent().permissions;
  const [sub, ...rest] = args;
  const rule = rest.join(' ').trim();
  const save = () => {
    const current = configManager.getConfig().permissions ?? {};
    const rules = engine.getRules();
    configManager.updateConfig({
      permissions: { ...current, allow: rules.allow, deny: rules.deny },
    });
  };
  if (sub === 'allow' || sub === 'deny') {
    if (!rule)
      return {
        kind: 'text',
        tone: 'warn',
        text: `Usage: /permissions ${sub} <rule>, e.g. shell(npm test*) or web_fetch(https://docs.python.org/**)`,
      };
    engine.addRule(sub, rule);
    save();
    return {
      kind: 'text',
      tone: 'success',
      text: `${sub === 'allow' ? 'Allowed' : 'Denied'} ${rule} (saved to your config)`,
    };
  }
  if (sub === 'remove') {
    if (!rule) return { kind: 'text', tone: 'warn', text: 'Usage: /permissions remove <rule>' };
    if (!engine.removeRule(rule)) return { kind: 'text', tone: 'error', text: `No rule ${rule}` };
    save();
    return { kind: 'text', tone: 'success', text: `Removed ${rule}` };
  }
  const rules = engine.getRules();
  const list = (items: string[]) => (items.length ? items.map(r => `\`${r}\``).join(', ') : 'none');
  return {
    kind: 'text',
    markdown: true,
    text: `**Permissions** (mode: ${engine.getMode()})
- Allow: ${list(rules.allow)}
- Deny: ${list(rules.deny)}
- Allowed this session: ${list(rules.session)}
- Writable without asking: ${list(rules.trustedDirs)}
- Always blocked: destructive commands such as \`rm -rf /\`, \`mkfs\`, \`format c:\`

Add with \`/permissions allow <rule>\` or \`/permissions deny <rule>\`; remove with \`/permissions remove <rule>\`.`,
  };
}

// ── dispatcher ────────────────────────────────────────────────────────────

export async function runCommand(input: string, ctx: CommandContext): Promise<CommandResult> {
  const [rawName, ...args] = input.slice(1).trim().split(/\s+/);
  const spec = findCommand(rawName ?? '');
  const { adapter, configManager, mcpManager } = ctx;
  const config = configManager.getConfig();
  const agent = adapter.getAgent();
  const rest = args.join(' ').trim();

  switch (spec?.name) {
    case 'help': {
      const extra = dynamicCommands(mcpManager);
      const section = extra.length
        ? `\n\n**Custom and MCP commands**\n${extra
            .map(c => `- \`/${c.name}${c.args ? ` ${c.args}` : ''}\` ${c.description}`)
            .join('\n')}`
        : '';
      return { kind: 'text', text: HELP_TEXT + section, markdown: true };
    }
    case 'exit':
      return { kind: 'exit' };
    case 'new':
      return { kind: 'new' };
    case 'clear':
      return { kind: 'clear-screen' };
    case 'init':
      return { kind: 'prompt', prompt: INIT_PROMPT };
    case 'logs':
      return { kind: 'screen', screen: 'logs' };
    case 'trace':
      return { kind: 'text', markdown: true, text: traceText(logger.getLogs()) };
    case 'thinking':
      return { kind: 'toggle', setting: 'thinking' };
    case 'verbose':
      return { kind: 'toggle', setting: 'verbose' };

    case 'model': {
      if (!args[0]) return { kind: 'picker', picker: 'model' };
      let models: string[];
      try {
        models = await adapter.listModelNames();
      } catch (error) {
        return {
          kind: 'text',
          tone: 'error',
          text: `Could not list models: ${(error as Error).message}`,
        };
      }
      const wanted = models.find(m => m === args[0]) ?? models.find(m => m.startsWith(args[0]));
      if (!wanted)
        return {
          kind: 'text',
          tone: 'error',
          text: `Model not found: ${args[0]}. Run /model to pick one.`,
        };
      configManager.updateConfig({ currentModel: wanted });
      await adapter.setModel(wanted);
      return { kind: 'model', model: wanted, text: `Switched to ${wanted}` };
    }

    case 'mode': {
      if (!args[0]) return { kind: 'picker', picker: 'mode' };
      const wanted = normalizePermissionMode(args[0]);
      if (!wanted) {
        return {
          kind: 'text',
          tone: 'error',
          text: `Unknown mode "${args[0]}". Options: ${PERMISSION_MODES.join(', ')}`,
        };
      }
      adapter.setMode(wanted);
      return { kind: 'mode', mode: wanted, text: `Permission mode: ${wanted}` };
    }

    case 'plan': {
      const next: PermissionMode =
        adapter.getMode() === 'plan' ? adapter.getModeBeforePlan() : 'plan';
      adapter.setMode(next);
      return {
        kind: 'mode',
        mode: next,
        text:
          next === 'plan'
            ? 'Plan mode on: the agent investigates read-only, then proposes a plan. /plan again to let it make changes.'
            : 'Plan mode off: the agent can make changes (with your approval).',
      };
    }

    case 'theme': {
      if (!args[0]) return { kind: 'picker', picker: 'theme' };
      if (!THEMES.includes(args[0]))
        return { kind: 'text', tone: 'error', text: `Themes: ${THEMES.join(', ')}` };
      configManager.updateConfig({ theme: args[0] });
      return { kind: 'theme', theme: args[0], text: `Theme: ${args[0]}` };
    }

    case 'undo':
      return { kind: 'text', tone: 'info', text: await adapter.undo() };

    case 'compact':
      try {
        return { kind: 'text', tone: 'success', text: await adapter.compact(rest || undefined) };
      } catch (error) {
        return {
          kind: 'text',
          tone: 'error',
          text: `Compaction failed: ${(error as Error).message}`,
        };
      }

    case 'context': {
      const prompt = await adapter.getSystemPrompt();
      const window = agent.getContextWindow();
      const sys = Math.ceil(prompt.length / 4);
      const hist = agent.estimateHistoryTokens();
      const pct = (n: number) => `${Math.round((n / window) * 100)}%`;
      const instructions = discoverInstructions();
      return {
        kind: 'text',
        markdown: true,
        text: `**Context window:** ${window} tokens (prompt profile: ${adapter.getProfile()})
- System prompt: ~${sys} tokens (${pct(sys)})
- Conversation: ~${hist} tokens (${pct(hist)}), ${agent.getHistory().length} messages
- Free: ~${Math.max(0, window - sys - hist)} tokens
- Saved memories: ${adapter.getFacts().list().length} (relevant ones are attached to each message)
- Instruction files: ${instructions.length ? instructions.map(f => `\`${f.path}\``).join(', ') : 'none (create one with /init or # note)'}

Older turns are summarized automatically near the limit; \`/compact\` does it now.`,
      };
    }

    case 'usage': {
      const s = ctx.stats();
      const minutes = Math.max(1, Math.round((Date.now() - s.startedAt) / 60_000));
      return {
        kind: 'text',
        markdown: true,
        text: `**This session** (${minutes} min)
- Turns: ${s.turns} · model calls: ${s.modelCalls}
- Tokens: ${s.promptTokens.toLocaleString()} in · ${s.completionTokens.toLocaleString()} out
- Average speed: ${s.tpsSamples ? `${(s.tpsTotal / s.tpsSamples).toFixed(1)} tok/s` : 'n/a'}
- Tool calls: ${s.toolCalls}${s.toolFailures ? ` (${s.toolFailures} failed)` : ''}${subagentUsage(adapter)}

Everything runs locally; nothing is billed.`,
      };
    }

    case 'memory':
      return memoryCommand(ctx, args);

    case 'sessions': {
      const sessions = adapter.listSessions().slice(0, 15);
      if (sessions.length === 0)
        return { kind: 'text', text: 'No saved sessions for this project yet.' };
      const current = adapter.getSessionId();
      return {
        kind: 'text',
        markdown: true,
        text: `**Recent sessions** (\`/resume\` to pick one)\n${sessions
          .map(
            s =>
              `- \`${s.id}\`${s.id === current ? ' (current)' : ''} ${s.updatedAt.slice(0, 16).replace('T', ' ')} · ${s.messageCount} msgs · ${s.title}`
          )
          .join('\n')}`,
      };
    }

    case 'resume': {
      if (!args[0]) return { kind: 'picker', picker: 'session' };
      const meta = adapter.resumeSession(args[0]);
      return meta
        ? { kind: 'resumed', text: `Resumed "${meta.title}" (${meta.messageCount} messages)` }
        : {
            kind: 'text',
            tone: 'error',
            text: `No session matching "${args[0]}". Run /resume to pick one.`,
          };
    }

    case 'copy': {
      const answer = adapter.lastAnswer();
      if (!answer) return { kind: 'text', tone: 'warn', text: 'Nothing to copy yet.' };
      const copied = await copyToClipboard(answer);
      return copied
        ? {
            kind: 'text',
            tone: 'success',
            text: `Copied the last answer (${answer.length} characters).`,
          }
        : {
            kind: 'text',
            tone: 'error',
            text: 'Could not access the clipboard. Use /export to save the conversation instead.',
          };
    }

    case 'export': {
      const file = path.resolve(process.cwd(), rest || `shell-ai-${adapter.getSessionId()}.md`);
      try {
        fs.writeFileSync(
          file,
          conversationMarkdown(agent.getHistory(), {
            model: agent.getModel(),
            session: adapter.getSessionId(),
          }),
          'utf8'
        );
        return { kind: 'text', tone: 'success', text: `Saved the conversation to ${file}` };
      } catch (error) {
        return {
          kind: 'text',
          tone: 'error',
          text: `Could not write ${file}: ${(error as Error).message}`,
        };
      }
    }

    case 'tools': {
      const tools = agent.getTools();
      return {
        kind: 'text',
        markdown: true,
        text: `**Tools (${tools.length})**\n${tools
          .map(t => `- \`${t.name}\` *${t.kind}* ${t.description.split(/(?<=\.)\s/)[0]}`)
          .join(
            '\n'
          )}\n\nRead-only tools run freely; others follow the permission mode (\`/permissions\`).`,
      };
    }

    case 'permissions':
      return permissionsCommand(ctx, args);

    case 'config': {
      if (!args[0]) return { kind: 'picker', picker: 'config' };
      const key = args[0];
      const raw = args.slice(1).join(' ');
      if (!raw) {
        if (!CONFIG_KEYS[key])
          return { kind: 'text', tone: 'error', text: `Unknown setting "${key}"` };
        return {
          kind: 'text',
          text: `${key} = ${formatConfigValue(config, key)} (${CONFIG_KEYS[key].describe})`,
        };
      }
      const parsed = parseConfigValue(key, raw);
      if (!parsed.ok) return { kind: 'text', tone: 'error', text: parsed.error };
      if (key === 'currentModel') return runCommand(`/model ${raw}`, ctx);
      if (key === 'theme') return runCommand(`/theme ${raw}`, ctx);
      configManager.updateConfig({ [key]: parsed.value } as Partial<AppConfig>);
      if (['temperature', 'maxTokens', 'contextWindow', 'think'].includes(key)) {
        adapter.applySettings({ [key]: parsed.value });
      }
      return {
        kind: 'text',
        tone: 'success',
        text: `${key} = ${String(parsed.value)}${CONFIG_KEYS[key].live ? '' : ' (takes effect after restarting Shell AI)'}`,
      };
    }

    case 'jobs': {
      const jobs = adapter.listJobs();
      return {
        kind: 'text',
        text:
          jobs.length === 0
            ? 'No background jobs.'
            : jobs
                .map(
                  j => `${j.id}  ${j.running ? 'running' : `exited (${j.exitCode})`}  ${j.command}`
                )
                .join('\n'),
      };
    }

    case 'mcp': {
      const [sub, target] = args;
      if (sub === 'trust') {
        const trusted = await mcpManager.trust(target ?? 'all');
        if (trusted.length === 0)
          return { kind: 'text', tone: 'warn', text: 'No untrusted project servers to trust.' };
        adapter.refreshTools();
        return {
          kind: 'text',
          tone: 'success',
          text: `Trusted and started: ${trusted.join(', ')}`,
        };
      }
      if (sub === 'reconnect') {
        await mcpManager.reconnect(target ?? 'all');
        adapter.refreshTools();
        return runCommand('/mcp', ctx);
      }
      const connections = mcpManager.getConnections();
      if (connections.length === 0) {
        return {
          kind: 'text',
          markdown: true,
          text: 'No MCP servers configured. Add one from your shell, e.g.\n\n```\nshell-ai mcp add github -e GITHUB_TOKEN=${GITHUB_TOKEN} -- npx -y @modelcontextprotocol/server-github\n```\n\nor put an `mcpServers` block in `~/.shell-ai/mcp.json` or the project’s `.mcp.json`.',
        };
      }
      const icon: Record<string, string> = {
        connected: '✓',
        failed: '✗',
        untrusted: '⚠',
        disabled: '–',
        connecting: '…',
      };
      const lines = connections.map(c => {
        const counts = c.isConnected
          ? ` · ${c.tools.length} tools${c.resources.length ? `, ${c.resources.length} resources` : ''}${c.prompts.length ? `, ${c.prompts.length} prompts` : ''}`
          : '';
        const detail =
          c.status === 'untrusted'
            ? ` · project server, not started until trusted (\`/mcp trust ${c.serverName}\`)`
            : c.error
              ? ` · ${c.error}`
              : '';
        return `- ${icon[c.status] ?? '?'} **${c.serverName}** *${c.scope}, ${c.transport}* ${c.status}${counts}${detail}`;
      });
      const prompts = mcpManager.getPrompts();
      return {
        kind: 'text',
        markdown: true,
        text: `**MCP servers**\n${lines.join('\n')}${prompts.length ? `\n\n**Prompts** (run as commands): ${prompts.map(p => `\`/${p.command}\``).join(', ')}` : ''}\n\n\`/mcp trust <name|all>\` · \`/mcp reconnect [name]\``,
      };
    }

    case 'doctor':
      return { kind: 'text', markdown: true, text: await doctor(ctx) };

    case 'info': {
      const usage = adapter.getLastUsage();
      const env = adapter.getEnvironment();
      return {
        kind: 'text',
        markdown: true,
        text: `- **Model:** ${agent.getModel()} on ${config.ollamaUrl} (${config.provider ?? 'ollama'})
- **Context:** ${usage ? `${usage.contextUsed} / ${usage.contextWindow} prompt tokens (${Math.round((usage.contextUsed / usage.contextWindow) * 100)}%; older turns are summarized at 80%) in a ${agent.getContextWindow()} token window` : `${agent.getContextWindow()} token window`}
- **Permission mode:** ${adapter.getMode()}
- **Shells:** ${(env.shells ?? []).map(s => s.name).join(', ') || 'none'}
- **Scratch folder:** \`${adapter.getTempDir()}\`
- **Session:** \`${adapter.getSessionId()}\`
- **Config file:** \`${configManager.getConfigPath()}\`
- **Log file:** \`${logger.getLogFilePath() ?? 'disabled'}\`
- **MCP tools:** ${toolRegistry.list().filter(t => t.name.startsWith('mcp-')).length}`,
      };
    }

    case 'prompt':
      return { kind: 'text', text: await adapter.getSystemPrompt() };

    case 'hooks': {
      if (args[0] === 'trust') {
        return adapter.trustHooks()
          ? {
              kind: 'text',
              tone: 'success',
              text: `Trusted ${projectHooksFile()}; its hooks are active now.`,
            }
          : { kind: 'text', tone: 'warn', text: 'This project has no .shell-ai/hooks.json.' };
      }
      if (args[0] === 'reload') {
        adapter.reloadHooks();
        return {
          kind: 'text',
          tone: 'success',
          text: `Reloaded hooks (${adapter.getHooks().hooks.length} active).`,
        };
      }
      const active = adapter.getHooks().hooks;
      const project = projectHooksStatus();
      const lines = active.map(
        h =>
          `- **${h.event}**${h.matcher ? ` \`${h.matcher}\`` : ''}: \`${h.command}\` *(${h.scope})*`
      );
      const projectNote =
        project.exists && !project.trusted
          ? `\n\n⚠ ${projectHooksFile()} exists but is not trusted, so its hooks do not run. Review it, then \`/hooks trust\`.`
          : '';
      return {
        kind: 'text',
        markdown: true,
        text: `**Hooks** (${active.length} active)\n${lines.join('\n') || 'None. Add them under "hooks" in ~/.shell-ai/config.json or in .shell-ai/hooks.json.'}${projectNote}\n\nEvents: PreToolUse, PostToolUse, UserPromptSubmit, Stop. \`/hooks reload\` after editing.`,
      };
    }

    case 'agents': {
      const manager = adapter.getSubagents();
      if (args[0] === 'stop') {
        const id = args[1] ?? manager.running()?.id;
        if (!id) return { kind: 'text', tone: 'error', text: 'No subagent is running.' };
        return manager.stop(id, 'user')
          ? { kind: 'text', tone: 'info', text: `Stopping ${id}. The agent will be told.` }
          : { kind: 'text', tone: 'error', text: `${id} is not running.` };
      }
      const agents = loadSubagents();
      const live = manager.list();
      const liveText = live.length
        ? `**This session**\n${live
            .map(
              a =>
                `- **${a.id}** *${a.status}${a.background ? ', background' : ''}*: ${a.description}${a.status === 'running' && a.activity ? ` (now: ${a.activity})` : ''} · ${(a.promptTokens + a.completionTokens).toLocaleString()} tokens`
            )
            .join('\n')}\n\n`
        : '';
      return {
        kind: 'text',
        markdown: true,
        text: `${liveText}**Subagents** (started with the \`task\` tool)\n${agents.map(a => `- **${a.name}** *${a.scope}*${a.tools ? ` [${a.tools.join(', ')}]` : ''}: ${a.description}`).join('\n')}\n\n\`/agents stop [id]\` stops a running subagent. Add your own in \`.shell-ai/agents/<name>.md\` (frontmatter: name, description, tools, model).`,
      };
    }

    case 'skills': {
      const skills = loadSkills();
      return {
        kind: 'text',
        markdown: true,
        text: skills.length
          ? `**Skills** (loaded on demand)\n${skills.map(s => `- **${s.name}** *${s.scope}*: ${s.description}`).join('\n')}`
          : 'No skills yet. Add a folder with a SKILL.md under `.shell-ai/skills/` (project) or `~/.shell-ai/skills/` (user).',
      };
    }

    case 'commands': {
      const custom = loadCustomCommands();
      return {
        kind: 'text',
        markdown: true,
        text: custom.length
          ? `**Custom commands**\n${custom.map(c => `- \`/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''}\` *${c.scope}*: ${c.description}`).join('\n')}`
          : 'No custom commands. Add Markdown files to `.shell-ai/commands/` (project) or `~/.shell-ai/commands/` (user); the file name becomes the command and `$ARGUMENTS` is replaced by what you type after it.',
      };
    }

    default: {
      const name = (rawName ?? '').toLowerCase();
      // Custom Markdown commands.
      const custom = loadCustomCommands().find(c => c.name === name);
      if (custom) return { kind: 'prompt', prompt: renderCommand(custom, rest) };
      // Prompts offered by MCP servers.
      const mcpPrompt = mcpManager.getPrompts?.().find(p => p.command === name);
      if (mcpPrompt) {
        try {
          return {
            kind: 'prompt',
            prompt: await mcpManager.getPromptText(mcpPrompt.server, mcpPrompt.prompt.name, args),
          };
        } catch (error) {
          return { kind: 'text', tone: 'error', text: (error as Error).message };
        }
      }
      return {
        kind: 'text',
        tone: 'warn',
        text: `Unknown command /${rawName ?? ''}. Type /help for the list.`,
      };
    }
  }
}

/** Custom and MCP prompt commands, for the palette and /help. */
export function dynamicCommands(mcpManager?: MCPManager): CommandSpec[] {
  const custom = loadCustomCommands().map(c => ({
    name: c.name,
    args: c.argumentHint,
    description: `${c.description} (${c.scope})`,
  }));
  const prompts = (mcpManager?.getPrompts?.() ?? []).map(p => ({
    name: p.command,
    args:
      p.prompt.arguments?.map(a => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(' ') ||
      undefined,
    description: `${p.prompt.description ?? p.prompt.name} (MCP ${p.server})`,
  }));
  return [...custom, ...prompts];
}

/** Timeline of the last turns from the agent's structured log entries. */
export function traceText(
  logs: { message: string; source?: string; details?: any }[],
  turns = 3
): string {
  const entries = logs.filter(
    l => l.source === 'agent' && (l.message === 'Model call' || l.message === 'Tool call')
  );
  if (entries.length === 0) return 'No turns recorded yet in this session.';
  const order: string[] = [];
  const byTurn = new Map<string, typeof entries>();
  for (const e of entries) {
    const id = String(e.details?.turnId ?? '?');
    if (!byTurn.has(id)) {
      byTurn.set(id, []);
      order.push(id);
    }
    byTurn.get(id)!.push(e);
  }
  const sections = order.slice(-turns).map(id => {
    const items = byTurn.get(id)!;
    let modelMs = 0;
    let toolMs = 0;
    const lines = items.map(e => {
      const d = e.details ?? {};
      if (e.message === 'Model call') {
        modelMs += d.ms ?? 0;
        const tps = d.tokensPerSecond ? `, ${Number(d.tokensPerSecond).toFixed(0)} tok/s` : '';
        const calls = d.toolCalls?.length ? ` → ${d.toolCalls.join(', ')}` : '';
        return `- model ${((d.ms ?? 0) / 1000).toFixed(1)}s (${d.promptTokens ?? '?'} in / ${d.completionTokens ?? '?'} out${tps})${calls}`;
      }
      toolMs += d.ms ?? 0;
      return `- ${d.ok ? '✓' : '✗'} ${d.tool} ${((d.ms ?? 0) / 1000).toFixed(1)}s${d.error ? ` — ${String(d.error).slice(0, 60)}` : ''}`;
    });
    const agent = items[0]?.details?.agentId;
    return `**${agent ? `${agent}, turn` : 'Turn'} ${id}**: model ${(modelMs / 1000).toFixed(1)}s, tools ${(toolMs / 1000).toFixed(1)}s\n${lines.join('\n')}`;
  });
  return sections.join('\n\n');
}

/** "# note" → append to AGENTS.md. */
export function addProjectNote(note: string): { text: string; tone: 'success' | 'error' } {
  try {
    const file = appendProjectInstruction(note);
    return { text: `Added to ${file}: ${note}`, tone: 'success' };
  } catch (error) {
    return { text: `Could not update AGENTS.md: ${(error as Error).message}`, tone: 'error' };
  }
}

export { formatConfigValue };
