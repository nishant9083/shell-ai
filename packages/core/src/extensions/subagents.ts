import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { Agent } from '../agent/loop.js';
import { ApprovalRequest, ApprovalResponse } from '../agent/events.js';
import { PermissionEngine } from '../permissions/engine.js';
import { Provider } from '../provider/types.js';
import { projectRoot, shellAIHome } from '../store/paths.js';
import { AgentTool, ToolKind, defineTool, fail, ok } from '../tools/tool.js';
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

const REPORT_RULES = `
When you are done, reply with a concise report for the agent that delegated this task:
- what you found or did, with file paths and line numbers where relevant
- anything left undone or uncertain
Do not ask questions; you cannot get answers. Work only on the task you were given.`;

export const BUILTIN_SUBAGENTS: SubagentDefinition[] = [
  {
    name: 'explore',
    description:
      'Read-only investigation: find where something is implemented, trace how code works, gather facts across many files. Cannot change anything.',
    systemPrompt: `You are a code exploration subagent. Search and read the codebase to answer the question you are given. Use grep and glob to locate code, then read only the relevant parts. Be thorough but efficient.${REPORT_RULES}`,
    tools: ['read', 'meta'],
    scope: 'builtin',
  },
  {
    name: 'general',
    description:
      'General multi-step task in its own context (e.g. implement a small isolated change and run its tests). Uses the same tools and approvals as you.',
    systemPrompt: `You are a subagent completing one self-contained software task. Investigate first, make focused changes that follow the project's conventions, and verify them (run tests or builds when available).${REPORT_RULES}`,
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
          systemPrompt: `${body.trim()}\n${REPORT_RULES}`,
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

/** Tools a subagent may use: filtered by its definition, never including `task`. */
export function toolsForSubagent(def: SubagentDefinition, all: AgentTool[]): AgentTool[] {
  const available = all.filter(t => t.name !== 'task' && t.name !== 'todo_write');
  if (!def.tools || def.tools.length === 0) return available;
  const wanted = new Set(def.tools);
  return available.filter(
    t => wanted.has(t.name) || (KINDS.includes(t.kind) && wanted.has(t.kind))
  );
}

export interface TaskToolOptions {
  provider: Provider;
  /** Model for subagents (e.g. a fast model); defaults to the main model. */
  model: () => string;
  /** The parent's tools (read at call time, so MCP changes are picked up). */
  tools: () => AgentTool[];
  permissions: PermissionEngine;
  requestApproval: (request: ApprovalRequest) => Promise<ApprovalResponse>;
  /** Environment and project context to give subagents (from the main system prompt). */
  context: () => string;
  contextWindow: number;
  maxTokens: number;
  temperature?: number;
  subagents: () => SubagentDefinition[];
  cwd?: () => string;
  maxSteps?: number;
}

export function createTaskTool(options: TaskToolOptions): AgentTool {
  const list = options
    .subagents()
    .map(a => `- ${a.name}: ${a.description}`)
    .join('\n');
  return defineTool({
    name: 'task',
    kind: 'meta',
    description:
      `Delegate a self-contained task to a subagent that works in its own context and returns a report. ` +
      `Use it for broad searches or investigations that would otherwise fill your context, or for an isolated subtask. ` +
      `Give complete instructions: the subagent cannot see this conversation.\nSubagents:\n${list}`,
    schema: z.object({
      description: z.string().describe('Three to six words describing the task'),
      prompt: z.string().min(10).describe('Complete, self-contained instructions for the subagent'),
      agent: z.string().optional().describe('Subagent name (default: explore)'),
    }),
    async run({ description, prompt, agent: agentName }, ctx) {
      const defs = options.subagents();
      const def = defs.find(d => d.name === (agentName ?? 'explore'));
      if (!def)
        return fail(
          `Unknown subagent "${agentName}". Available: ${defs.map(d => d.name).join(', ')}`
        );
      const tools = toolsForSubagent(def, options.tools());
      const child = new Agent({
        provider: options.provider,
        model: def.model ?? options.model(),
        tools,
        permissions: options.permissions,
        systemPrompt: `${def.systemPrompt}\n\n${options.context()}`,
        contextWindow: options.contextWindow,
        maxTokens: options.maxTokens,
        temperature: options.temperature,
        maxSteps: options.maxSteps ?? 25,
        autoCompact: true,
        requestApproval: options.requestApproval,
        cwd: options.cwd,
      });
      ctx.emit?.({ type: 'output', text: `${def.name}: ${description}\n` });
      let report = '';
      let error: string | undefined;
      let steps = 0;
      for await (const event of child.run(prompt, ctx.signal)) {
        if (event.type === 'tool_start') {
          steps++;
          const target = String(
            event.input.path ??
              event.input.pattern ??
              event.input.command ??
              event.input.query ??
              ''
          );
          ctx.emit?.({ type: 'output', text: `  ${event.name} ${target}\n` });
        } else if (event.type === 'assistant_message') {
          report = event.text;
        } else if (event.type === 'error') {
          error = event.error.message;
        } else if (event.type === 'done' && event.reason === 'cancelled') {
          throw new Error('aborted');
        }
      }
      if (!report)
        return fail(
          `The ${def.name} subagent did not produce a report${error ? `: ${error}` : ''}.`
        );
      return ok(`${report}${error ? `\n\n(The subagent stopped early: ${error})` : ''}`, {
        agent: def.name,
        steps,
      });
    },
  });
}
