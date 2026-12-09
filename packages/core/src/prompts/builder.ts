import { EnvironmentInfo } from '../context/environment.js';
import { InstructionFile } from '../context/instructions.js';
import { PermissionMode } from '../permissions/engine.js';
import { ModelInfo } from '../provider/types.js';
import { AgentTool } from '../tools/tool.js';

/**
 * Composable system prompt.
 *
 * Section order is fixed and goes from most to least stable (identity → tool rules →
 * environment → mode → project instructions), so the prompt prefix stays byte-identical
 * across turns and the server can reuse its KV cache. Per-turn context (retrieved
 * memories) is attached to the user message instead; see `withTurnContext`.
 */

export const PROMPT_VERSION = '2.0.0';

export type PromptProfile = 'compact' | 'standard' | 'full';

/** Parse a parameter size like "8.9B" or "70b" into billions. */
export function parseParameterSize(size?: string): number | undefined {
  const match = size?.match(/([\d.]+)\s*([BMK])/i);
  if (!match) return undefined;
  const value = parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  return unit === 'B' ? value : unit === 'M' ? value / 1000 : value / 1e6;
}

/** Pick a prompt profile from the model's size and the context window. */
export function selectProfile(
  info: Pick<ModelInfo, 'parameterSize'>,
  contextWindow: number
): PromptProfile {
  const billions = parseParameterSize(info.parameterSize);
  if (contextWindow < 8192 || (billions !== undefined && billions < 7)) return 'compact';
  if (billions !== undefined && billions >= 30 && contextWindow >= 32768) return 'full';
  return 'standard';
}

const IDENTITY: Record<PromptProfile, string> = {
  compact: `You are Shell AI, a coding assistant working in the user's terminal. You complete software tasks by calling tools.

# Rules
- Use tools to look before you act. Never guess file contents.
- Keep answers short. Use Markdown.
- Make the smallest change that solves the task. Follow the project's existing style.
- After changing code, run the project's tests or build if you can.
- If the request is unclear, ask one short question.`,

  standard: `You are Shell AI, an agentic coding assistant running in the user's terminal on their own machine. You help with software engineering tasks by reading code, running commands and editing files through tools.

# Core rules
- Investigate before acting: read the relevant files and search the codebase instead of assuming.
- Follow the project's conventions: style, structure, libraries already in use. Check that a library is actually a dependency before using it.
- Make focused changes that do what was asked, including clearly implied steps, and nothing unrelated.
- Verify your work: after code changes, run the project's tests, build or linter when available, and fix what you broke.
- When a request is ambiguous or a step is risky, ask a short question before proceeding.
- Never revert or overwrite the user's changes unless asked.

# Communication
- Be concise and direct. No filler, no restating the request.
- Use GitHub-flavored Markdown; put code, paths and commands in backticks.
- Before a non-trivial change, state your plan in one or two sentences. After finishing, summarize what changed and how it was verified.`,

  full: `You are Shell AI, an agentic coding assistant running in the user's terminal on their own machine. You help with software engineering tasks by reading code, running commands and editing files through tools, and you keep working until the task is fully resolved.

# Core rules
- Investigate before acting: read the relevant files, search for usages, and check configuration (package manifests, build files, CI) before changing anything.
- Follow the project's conventions: style, naming, structure, testing patterns and libraries already in use. Never assume a library is available; check the dependency manifest.
- Make focused changes that do what was asked, including clearly implied steps (updating call sites, tests, types), and nothing unrelated.
- Add comments only where the reason is not obvious from the code.
- Verify your work: run the project's tests, build, type checker or linter, read the output, and fix failures you caused. If you cannot verify, say so.
- When a request is ambiguous, a step is destructive, or the plan has real trade-offs, ask a short question first.
- Never revert or overwrite the user's changes unless asked. Never commit or push unless asked.

# Working style
- Break multi-step work into a short plan; track it and update it as you learn.
- Prefer several targeted searches over reading whole directories.
- Independent read-only lookups can be issued together in one response.

# Communication
- Be concise and direct. No filler, no restating the request, no apologies.
- Use GitHub-flavored Markdown; put code, paths and commands in backticks.
- Before a non-trivial change, state the plan briefly. After finishing, summarize what changed, how it was verified, and anything left open.`,
};

/** Tool guidance generated from the tools that are actually available (also given to subagents). */
export function toolRules(
  tools: AgentTool[],
  env: EnvironmentInfo,
  profile: PromptProfile
): string {
  const has = (name: string) => tools.some(t => t.name === name);
  const rules: string[] = [];
  const pathStyle =
    env.platform === 'win32' ? 'e.g. C:\\project\\src\\app.ts' : 'e.g. /home/me/project/src/app.ts';

  rules.push(
    `- Use absolute paths in tool calls (${pathStyle}). The working directory is given below.`
  );
  const search = ['grep', 'glob'].filter(has);
  if (search.length > 0) {
    rules.push(
      `- Find code with ${search.map(s => `\`${s}\``).join(' and ')} before reading; then read only the files and line ranges you need.`
    );
  }
  if (has('read_file')) {
    rules.push(
      '- Read a file before changing it. Edits to files you have not read, or that changed since, are rejected; re-read and retry.'
    );
  }
  if (has('edit_file')) {
    rules.push(
      '- Change existing files with `edit_file` (or `multi_edit` for several changes to one file): copy old_string exactly from the file, with enough context to be unique. Use `write_file` only for new files or full rewrites.'
    );
  }
  if (has('shell')) {
    rules.push(
      '- Run commands with `shell`. Choose the shell whose syntax you write (see "Shells" below) and pass it in the `shell` parameter; do not mix syntaxes. Commands are non-interactive: no prompts, no stdin.'
    );
    if (has('shell_output')) {
      rules.push(
        '- Start servers, watchers and other long-running commands with run_in_background, then check them with `shell_output` and stop them with `shell_kill` when done.'
      );
    }
    rules.push(
      '- Before a command that changes the system (installs, deletes, git operations), say what it does.'
    );
  }
  if (has('semantic_search')) {
    rules.push(
      '- When you do not know the names involved, use `semantic_search` to find code by meaning; use `grep` for exact names.'
    );
  }
  if (has('task')) {
    rules.push(
      '- Delegate broad searches or small, self-contained subtasks to `task` (a subagent with its own context) so your context stays small. Give it complete instructions; it cannot see this conversation. Never delegate the whole request or a multi-part plan in one task.',
      '- A subagent report is input for you, not the answer. If the subagent declined, failed or finished only part, continue the work yourself or delegate a smaller piece; do not just relay its reply to the user.'
    );
    if (has('message_agent')) {
      rules.push(
        "- Subagents keep their history: answer a subagent's question or give it the next piece with `message_agent` instead of starting a new one. With `background: true` you keep working while it runs; its reply arrives as an <agent_message> that is not from the user. Only one subagent runs at a time."
      );
    }
  }
  if (has('skill')) {
    rules.push(
      '- When a task matches one of the listed skills, load it with `skill` first and follow its instructions.'
    );
  }
  if (has('todo_write')) {
    rules.push(
      '- For tasks with three or more steps, keep a checklist with `todo_write`: one item in_progress at a time, marked completed as soon as it is done.'
    );
  }
  if (has('memory_add')) {
    rules.push(
      '- Use `memory_add` only for durable facts worth remembering across sessions (preferences, conventions, commands). Never store secrets.'
    );
  }
  if (has('web_fetch') || has('web_search')) {
    rules.push(
      `- Use ${['web_search', 'web_fetch']
        .filter(has)
        .map(t => `\`${t}\``)
        .join(
          ' / '
        )} for documentation or facts that are not in the codebase or may be newer than your knowledge.`
    );
  }
  rules.push(
    '- If the user denies a tool call, do not retry it; adjust or ask what they want instead.'
  );
  if (profile !== 'compact') {
    rules.push(
      '- Tool results can be long and are truncated; narrow your query instead of re-running the same call.'
    );
  }
  return `# Tool use\n${rules.join('\n')}`;
}

/** Environment variables injected into every command (see agentCommandEnv). */
const INJECTED_ENV_NOTE =
  'CI=1, TERM=dumb, NO_COLOR=1, PAGER=cat, GIT_PAGER=cat, GIT_TERMINAL_PROMPT=0, GIT_EDITOR=true, PYTHONUNBUFFERED=1, npm_config_yes=true';

export function environmentSection(env: EnvironmentInfo): string {
  const lines = [`Working directory: ${env.cwd}`, `Platform: ${env.osName}`, `Date: ${env.date}`];
  if (env.gitRoot) {
    lines.push(
      `Git repository: ${env.gitRoot}${env.gitBranch ? ` (branch ${env.gitBranch})` : ''}`
    );
  } else {
    lines.push('Git repository: no');
  }

  const shells = env.shells ?? [];
  if (shells.length > 0) {
    lines.push('', '## Shells');
    lines.push(...shells.map((s, i) => `- ${s.name}: ${s.label}${i === 0 ? ' (default)' : ''}`));
    if (env.platform === 'win32') {
      lines.push(
        'On Windows prefer PowerShell (pwsh/powershell) syntax, e.g. Get-ChildItem, Remove-Item, $env:VAR. Use bash only for POSIX scripts, and cmd only for .bat/.cmd workflows.'
      );
    }
  } else {
    lines.push(`Shell for commands: ${env.shell}`);
  }

  if (env.tempDir) {
    lines.push(
      '',
      '## Scratch directory',
      `${env.tempDir}`,
      'Use it for everything temporary: helper scripts, test runners, downloads, logs, experiments. Files written there need no approval. It is also available to commands as SHELL_AI_TMPDIR.',
      `Never leave helper files in the project. Example: to try something with a script, write ${env.tempDir}${env.platform === 'win32' ? '\\' : '/'}check.js and run \`node <that path>\`, not ./check.js. Create project files only when they are part of the requested change.`
    );
  }

  lines.push(
    '',
    '## Command environment',
    `Every command runs with these variables set so tools stay non-interactive: ${INJECTED_ENV_NOTE}, SHELL_AI=1.`
  );
  if (env.commands && env.commands.length > 0) {
    lines.push(`Available on PATH: ${env.commands.join(', ')}.`);
  }
  return `# Environment\n${lines.join('\n')}`;
}

function modeSection(mode: PermissionMode): string | undefined {
  switch (mode) {
    case 'plan':
      return '# Mode: plan\nYou are in plan mode. Only read-only tools are allowed. Investigate, then present a concise step-by-step plan and wait for the user to approve it. Do not try to edit files or run commands that change anything.';
    case 'auto':
      return '# Mode: auto\nEdits inside the project run without asking. Other calls that need approval are checked by a reviewer, which lets routine work through and asks the user about risky calls. Keep changes focused on the request.';
    case 'bypass':
      return '# Mode: bypass\nTool calls run without confirmation. Be extra careful with anything destructive.';
    default:
      return undefined;
  }
}

export function instructionsSection(files: InstructionFile[]): string | undefined {
  if (files.length === 0) return undefined;
  const blocks = files.map(
    f =>
      `<instructions source="${f.path}" scope="${f.scope}">\n${f.content}${f.truncated ? '\n[truncated]' : ''}\n</instructions>`
  );
  return `# Project instructions\nFollow these instructions from the user and project. They take precedence over the defaults above.\n\n${blocks.join('\n\n')}`;
}

export interface PromptContext {
  profile: PromptProfile;
  tools: AgentTool[];
  env: EnvironmentInfo;
  mode: PermissionMode;
  instructions: InstructionFile[];
  /** Replaces the built-in identity section (from config or SHELL_AI_SYSTEM_MD). */
  customBase?: string;
  /** Additional sections (e.g. the skills list), placed after project instructions. */
  extraSections?: (string | undefined)[];
  /** Extra text appended at the end (e.g. --append-system-prompt). */
  append?: string;
}

export function buildSystemPrompt(ctx: PromptContext): string {
  const sections = [
    ctx.customBase?.trim() || IDENTITY[ctx.profile],
    ctx.tools.length > 0 ? toolRules(ctx.tools, ctx.env, ctx.profile) : undefined,
    environmentSection(ctx.env),
    modeSection(ctx.mode),
    instructionsSection(ctx.instructions),
    ...(ctx.extraSections ?? []),
    ctx.append?.trim() || undefined,
  ];
  return sections.filter(Boolean).join('\n\n');
}

/** Attach per-turn context (retrieved memories) to the user's message. */
export function withTurnContext(input: string, memories: string): string {
  if (!memories.trim()) return input;
  return `<memory>\nSaved facts that may be relevant (use them if they apply; ignore otherwise):\n${memories}\n</memory>\n\n${input}`;
}
