import * as fs from 'fs';
import * as path from 'path';

import { projectRoot, shellAIHome } from '../store/paths.js';
import { AgentTool, ToolKind } from '../tools/tool.js';
import { logger } from '../utils/logger.js';

import { parseFrontmatter } from './commands.js';

/**
 * Subagents: the `task` tool hands a self-contained job to a child agent with its own,
 * empty context window. Only the child's final report comes back, which keeps the main
 * conversation small; this matters most with local models' limited context.
 *
 * Built in: `explore` (read-only search and reading) and `general` (all tools except
 * `task`). Custom agents: .shell-ai/agents/<name>.md or ~/.shell-ai/agents/<name>.md:
 *
 *   ---
 *   name: test-writer
 *   description: Writes unit tests for a given module
 *   tools: read_file, grep, glob, write_file, shell      (names or kinds; default: all)
 *   model: qwen3:8b                                      (optional)
 *   ---
 *   You write focused unit tests that follow the project's existing test style…
 */

export interface SubagentDefinition {
  name: string;
  description: string;
  systemPrompt: string;
  /** Tool names or kinds (read, write, exec, network, meta) the subagent may use. */
  tools?: string[];
  model?: string;
  scope: 'builtin' | 'user' | 'project';
}

export const MAX_SUBAGENT_STEPS = 25;

const WORKING_RULES = `
# How you work
- You are a subagent: another agent gave you this task. You do it by calling tools, over as many steps as you need (up to ${MAX_SUBAGENT_STEPS} model calls). This is not a single reply: start with a tool call.
- Never decline a task because it looks large. Do the most important part first, as much as fits, and report what is left.
- When something is unclear, make a reasonable choice and say so in your report. Only when you are truly blocked by a decision that is not yours (for example, which of two incompatible designs to use), stop and end your reply with one clear question. The agent that gave you the task can answer it and continue you.
- Messages from that agent can arrive while you work, marked <agent_message from="main">. Take them into account.
- Work only on the task you were given.

# Your final reply
When you are done, or cannot go further, reply with a concise report for the agent that delegated this task:
- what you found or did, with file paths and line numbers where relevant
- anything left undone or uncertain, and what blocked you (the command, error or missing information)
- your question, if you need an answer to go on`;

export const BUILTIN_SUBAGENTS: SubagentDefinition[] = [
  {
    name: 'explore',
    description:
      'Read-only investigation: find where something is implemented, trace how code works, gather facts across many files. Cannot change anything.',
    systemPrompt: `You are a code exploration subagent. Search and read the codebase to answer the question you are given. Use grep and glob to locate code, then read only the relevant parts. Be thorough but efficient.${WORKING_RULES}`,
    tools: ['read', 'meta'],
    scope: 'builtin',
  },
  {
    name: 'general',
    description:
      'General multi-step task in its own context (e.g. implement a small isolated change and run its tests). Uses the same tools and approvals as you.',
    systemPrompt: `You are a subagent completing one self-contained software task. Investigate first, make focused changes that follow the project's conventions, and verify them (run tests or builds when available).${WORKING_RULES}`,
    scope: 'builtin',
  },
];

export function subagentDirs(
  cwd: string = process.cwd()
): { dir: string; scope: 'user' | 'project' }[] {
  return [
    { dir: path.join(shellAIHome(), 'agents'), scope: 'user' },
    { dir: path.join(projectRoot(cwd), '.shell-ai', 'agents'), scope: 'project' },
  ];
}

/** Built-in subagents plus user and project definitions (later ones override earlier). */
export function loadSubagents(cwd: string = process.cwd()): SubagentDefinition[] {
  const byName = new Map(BUILTIN_SUBAGENTS.map(a => [a.name, a]));
  for (const { dir, scope } of subagentDirs(cwd)) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.md'));
    } catch {
      continue;
    }
    for (const file of files) {
      try {
        const { data, body } = parseFrontmatter(fs.readFileSync(path.join(dir, file), 'utf8'));
        const name = String(data.name ?? file.replace(/\.md$/i, ''))
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-');
        const tools = Array.isArray(data.tools)
          ? data.tools.map(String)
          : typeof data.tools === 'string'
            ? data.tools
                .split(',')
                .map(s => s.trim())
                .filter(Boolean)
            : undefined;
        byName.set(name, {
          name,
          description: String(data.description ?? body.trim().split('\n')[0] ?? name),
          systemPrompt: `${body.trim()}\n${WORKING_RULES}`,
          tools,
          model: typeof data.model === 'string' ? data.model : undefined,
          scope,
        });
      } catch (error) {
        logger.warn(`Could not load subagent ${file}`, 'subagents', error);
      }
    }
  }
  return [...byName.values()];
}

const KINDS: ToolKind[] = ['read', 'write', 'exec', 'network', 'meta'];

/** Tools only the main agent has: subagents cannot start or steer other agents. */
export const MAIN_AGENT_ONLY_TOOLS = new Set(['task', 'message_agent', 'stop_agent', 'todo_write']);

/** Tools a subagent may use: filtered by its definition, never the main agent's own. */
export function toolsForSubagent(def: SubagentDefinition, all: AgentTool[]): AgentTool[] {
  const available = all.filter(t => !MAIN_AGENT_ONLY_TOOLS.has(t.name));
  if (!def.tools || def.tools.length === 0) return available;
  const wanted = new Set(def.tools);
  return available.filter(
    t => wanted.has(t.name) || (KINDS.includes(t.kind) && wanted.has(t.kind))
  );
}
