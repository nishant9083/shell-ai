import {
  ConfigManager,
  MCPManager,
  PERMISSION_MODES,
  PermissionMode,
  appendProjectInstruction,
  discoverInstructions,
  logger,
  toolRegistry,
} from '@shell-ai/core';

import type { AgentAdapter } from '../cli/agent-adapter.js';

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

export interface CommandContext {
  adapter: AgentAdapter;
  configManager: ConfigManager;
  mcpManager: MCPManager;
}

export type CommandResult =
  | { kind: 'text'; text: string; tone?: 'info' | 'success' | 'warn' | 'error'; markdown?: boolean }
  | { kind: 'prompt'; prompt: string; display: string }
  | { kind: 'clear' }
  | { kind: 'exit' }
  | { kind: 'mode'; mode: PermissionMode; text: string }
  | { kind: 'model'; model: string; text: string }
  | { kind: 'toggle'; setting: 'thinking' | 'verbose'; text: string };

export interface CommandSpec {
  name: string;
  args?: string;
  description: string;
  aliases?: string[];
}

export const COMMANDS: CommandSpec[] = [
  { name: 'help', description: 'Commands and keyboard shortcuts', aliases: ['?'] },
  { name: 'model', args: '[name]', description: 'Show models or switch to one' },
  {
    name: 'mode',
    args: '[mode]',
    description: 'Permission mode: default, acceptEdits, plan, bypass',
  },
  { name: 'plan', description: 'Toggle plan mode (read-only, then propose a plan)' },
  { name: 'undo', description: 'Revert the last turn’s file changes' },
  { name: 'compact', args: '[focus]', description: 'Summarize older turns to free up context' },
  { name: 'context', description: 'What is using the context window' },
  { name: 'memory', args: '[add|user|forget]', description: 'Saved memories' },
  { name: 'init', description: 'Have the agent write AGENTS.md for this project' },
  { name: 'sessions', description: 'Saved sessions for this project' },
  { name: 'resume', args: '<id>', description: 'Continue a saved session' },
  { name: 'jobs', description: 'Background commands started by the agent' },
  { name: 'mcp', description: 'MCP server status' },
  { name: 'info', description: 'Model, server, tools and paths' },
  { name: 'logs', description: 'Recent log entries' },
  { name: 'prompt', description: 'Show the system prompt' },
  { name: 'thinking', description: 'Show or hide model thinking (Ctrl+T)' },
  { name: 'verbose', description: 'Show full tool output (Ctrl+O)' },
  { name: 'clear', description: 'Start a new conversation' },
  { name: 'exit', description: 'Quit', aliases: ['quit'] },
];

export const HELP_TEXT = `**Commands**
${COMMANDS.map(c => `- \`/${c.name}${c.args ? ` ${c.args}` : ''}\` ${c.description}`).join('\n')}

**Input**
- \`@path\` attach a file · \`!cmd\` run a shell command yourself · \`# note\` add to AGENTS.md
- Enter send · Ctrl+J, Alt+Enter or a trailing \`\\\` new line · ↑/↓ history
- Home/End, Ctrl+A/E line start/end · Alt+←/→ words · Ctrl+U/K/W delete · Ctrl+Y paste back

**While the agent works**
- Esc or Ctrl+C interrupts · typing queues your next message
- Shift+Tab cycles permission mode · Ctrl+T thinking · Ctrl+O full tool output
- Ctrl+C twice (or Ctrl+D on an empty prompt) quits`;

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
          text: 'No saved memories yet. Add one with `/memory add <fact>`, or ask the agent to remember something.',
          markdown: true,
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

export async function runCommand(input: string, ctx: CommandContext): Promise<CommandResult> {
  const [rawName, ...args] = input.slice(1).trim().split(/\s+/);
  const name = (rawName ?? '').toLowerCase();
  const { adapter, configManager, mcpManager } = ctx;
  const config = configManager.getConfig();
  const agent = adapter.getAgent();

  switch (name) {
    case 'help':
    case '?':
      return { kind: 'text', text: HELP_TEXT, markdown: true };
    case 'exit':
    case 'quit':
      return { kind: 'exit' };
    case 'clear':
      return { kind: 'clear' };
    case 'init':
      return { kind: 'prompt', prompt: INIT_PROMPT, display: '/init' };

    case 'model': {
      let models: string[] = [];
      try {
        models = await adapter.listModelNames();
      } catch (error) {
        return {
          kind: 'text',
          tone: 'error',
          text: `Could not list models: ${(error as Error).message}`,
        };
      }
      if (!args[0]) {
        return {
          kind: 'text',
          markdown: true,
          text: `**Models** (switch with \`/model <name>\`)\n${models.map(m => `- ${m === agent.getModel() ? `**${m}** (current)` : m}`).join('\n')}`,
        };
      }
      const wanted = models.find(m => m === args[0]) ?? models.find(m => m.startsWith(args[0]));
      if (!wanted) return { kind: 'text', tone: 'error', text: `Model not found: ${args[0]}` };
      configManager.updateConfig({ currentModel: wanted });
      await adapter.setModel(wanted);
      return { kind: 'model', model: wanted, text: `Switched to ${wanted}` };
    }

    case 'mode': {
      const wanted = args[0] as PermissionMode | undefined;
      if (!wanted)
        return {
          kind: 'text',
          text: `Permission mode: ${adapter.getMode()} (options: ${PERMISSION_MODES.join(', ')})`,
        };
      if (!PERMISSION_MODES.includes(wanted)) {
        return {
          kind: 'text',
          tone: 'error',
          text: `Unknown mode "${wanted}". Options: ${PERMISSION_MODES.join(', ')}`,
        };
      }
      adapter.setMode(wanted);
      return { kind: 'mode', mode: wanted, text: `Permission mode: ${wanted}` };
    }

    case 'plan': {
      const next: PermissionMode = adapter.getMode() === 'plan' ? 'default' : 'plan';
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

    case 'undo':
      return { kind: 'text', tone: 'info', text: adapter.undo() };

    case 'compact': {
      try {
        return {
          kind: 'text',
          tone: 'success',
          text: await adapter.compact(args.join(' ').trim() || undefined),
        };
      } catch (error) {
        return {
          kind: 'text',
          tone: 'error',
          text: `Compaction failed: ${(error as Error).message}`,
        };
      }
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
- Saved memories: ${adapter.getFacts().list().length} (relevant ones are attached to each message)
- Instruction files: ${instructions.length ? instructions.map(f => `\`${f.path}\``).join(', ') : 'none (create one with /init or # note)'}

Older turns are summarized automatically near the limit; \`/compact\` does it now.`,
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
        text: `**Recent sessions** (resume with \`/resume <id>\`)\n${sessions
          .map(
            s =>
              `- \`${s.id}\`${s.id === current ? ' (current)' : ''} ${s.updatedAt.slice(0, 16).replace('T', ' ')} · ${s.messageCount} msgs · ${s.title}`
          )
          .join('\n')}`,
      };
    }

    case 'resume': {
      if (!args[0])
        return { kind: 'text', tone: 'warn', text: 'Usage: /resume <session id> (see /sessions)' };
      const meta = adapter.resumeSession(args[0]);
      return meta
        ? {
            kind: 'text',
            tone: 'success',
            text: `Resumed "${meta.title}" (${meta.messageCount} messages). The agent remembers that conversation.`,
          }
        : { kind: 'text', tone: 'error', text: `No session matching "${args[0]}". See /sessions.` };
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
      const connections = mcpManager.getConnections();
      return {
        kind: 'text',
        text:
          connections.length === 0
            ? 'No MCP servers configured (~/.shell-ai/mcp.json).'
            : connections
                .map(
                  c =>
                    `${c.serverName}: ${c.isConnected ? 'connected' : 'disconnected'} (${c.tools.length} tools)`
                )
                .join('\n'),
      };
    }

    case 'info': {
      const usage = adapter.getLastUsage();
      const env = adapter.getEnvironment();
      const tools = agent.getTools().map(t => t.name);
      return {
        kind: 'text',
        markdown: true,
        text: `- **Model:** ${agent.getModel()} on ${config.ollamaUrl} (${config.provider ?? 'ollama'})
- **Context:** ${usage ? `${usage.contextUsed} / ${usage.contextWindow} tokens` : `${agent.getContextWindow()} token window`}${usage?.tokensPerSecond ? `, ${usage.tokensPerSecond.toFixed(1)} tok/s` : ''}
- **Permission mode:** ${adapter.getMode()}
- **Shells:** ${(env.shells ?? []).map(s => s.name).join(', ') || 'none'}
- **Scratch folder:** \`${adapter.getTempDir()}\`
- **Session:** \`${adapter.getSessionId()}\`
- **Log file:** \`${logger.getLogFilePath() ?? 'disabled'}\`
- **Tools (${tools.length}):** ${tools.join(', ')}
- **Registered MCP tools:** ${toolRegistry.list().filter(t => t.name.startsWith('mcp-')).length}`,
      };
    }

    case 'logs': {
      const logs = logger.getLogs().slice(-25);
      return {
        kind: 'text',
        text:
          logs.length === 0
            ? 'No log entries yet.'
            : `${logs.map(l => `${l.timestamp.toISOString().slice(11, 19)} ${l.level.toUpperCase().padEnd(5)} ${l.source ? `[${l.source}] ` : ''}${l.message}`).join('\n')}\n\nFull log: ${logger.getLogFilePath() ?? 'disabled'}`,
      };
    }

    case 'prompt':
      return { kind: 'text', text: await adapter.getSystemPrompt() };

    case 'thinking':
      return { kind: 'toggle', setting: 'thinking', text: '' };
    case 'verbose':
      return { kind: 'toggle', setting: 'verbose', text: '' };

    default:
      return {
        kind: 'text',
        tone: 'warn',
        text: `Unknown command /${name}. Type /help for the list.`,
      };
  }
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
