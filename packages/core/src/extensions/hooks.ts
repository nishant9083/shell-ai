import { spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { ShellInfo } from '../context/environment.js';
import { projectDataDir, projectRoot, readJsonFile, writeFileAtomic } from '../store/paths.js';
import { killTree, shellInvocation } from '../tools/v2/shell.js';
import { logger } from '../utils/logger.js';

/**
 * Hooks: user commands that run on agent events.
 *
 *   "hooks": {
 *     "PostToolUse": [{ "matcher": "edit_file|write_file", "command": "npx prettier --write \"$SHELL_AI_FILE\"" }],
 *     "PreToolUse":  [{ "matcher": "shell", "command": "node scripts/check-command.js" }]
 *   }
 *
 * A hook gets the event as JSON on stdin and SHELL_AI_* environment variables.
 *   exit 0  → OK. Stdout may be JSON: {"decision": "block"|"allow", "reason": "…", "additionalContext": "…"}
 *   exit 2  → block (PreToolUse, UserPromptSubmit) or feed stderr back to the model (PostToolUse)
 *   other   → hook error; logged and otherwise ignored
 *
 * User hooks live in ~/.shell-ai/config.json; project hooks in <root>/.shell-ai/hooks.json,
 * which only run after the user trusts that file's content.
 */

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop' | 'SubagentStop';
export const HOOK_EVENTS: HookEvent[] = [
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'Stop',
  'SubagentStop',
];

export interface HookSpec {
  /** Regex on the tool name (tool events only); empty or "*" matches everything. */
  matcher?: string;
  command: string;
  /** Timeout in seconds (default 60). */
  timeout?: number;
}

export type HookConfig = Partial<Record<HookEvent, HookSpec[]>>;

export interface LoadedHook extends HookSpec {
  event: HookEvent;
  scope: 'user' | 'project';
}

export interface HookOutcome {
  /** Set when a hook blocked the action. */
  block?: string;
  /** A hook explicitly allowed a tool call (skips the approval prompt). */
  allow?: boolean;
  /** Text to give the model (feedback after a tool, context for a prompt). */
  feedback?: string;
}

export interface HookPayload {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_result?: { ok: boolean; content: string };
  prompt?: string;
  reason?: string;
  /** SubagentStop: the subagent's id (e.g. general-1) and its final reply. */
  agent_id?: string;
  reply?: string;
}

export function matches(hook: HookSpec, toolName?: string): boolean {
  if (!hook.matcher || hook.matcher === '*' || toolName === undefined) return true;
  try {
    return new RegExp(`^(?:${hook.matcher})$`).test(toolName);
  } catch {
    return hook.matcher === toolName;
  }
}

export function projectHooksFile(cwd: string = process.cwd()): string {
  return path.join(projectRoot(cwd), '.shell-ai', 'hooks.json');
}

function hookTrustFile(cwd: string): string {
  return path.join(projectDataDir(cwd), 'hooks-trust.json');
}

function fingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Project hooks file content, and whether its current content is trusted. */
export function projectHooksStatus(cwd: string = process.cwd()): {
  exists: boolean;
  trusted: boolean;
  config: HookConfig;
} {
  const file = projectHooksFile(cwd);
  if (!fs.existsSync(file)) return { exists: false, trusted: false, config: {} };
  const text = fs.readFileSync(file, 'utf8');
  const trusted =
    readJsonFile<{ hash?: string }>(hookTrustFile(cwd), {}).hash === fingerprint(text);
  let config: HookConfig = {};
  try {
    const raw = JSON.parse(text);
    config = (raw.hooks ?? raw) as HookConfig;
  } catch (error) {
    logger.warn(`Invalid ${file}`, 'hooks', error);
  }
  return { exists: true, trusted, config };
}

export function trustProjectHooks(cwd: string = process.cwd()): boolean {
  const file = projectHooksFile(cwd);
  if (!fs.existsSync(file)) return false;
  writeFileAtomic(
    hookTrustFile(cwd),
    JSON.stringify({ hash: fingerprint(fs.readFileSync(file, 'utf8')) })
  );
  return true;
}

export function loadHooks(
  userConfig: HookConfig | undefined,
  cwd: string = process.cwd()
): LoadedHook[] {
  const hooks: LoadedHook[] = [];
  const add = (config: HookConfig | undefined, scope: LoadedHook['scope']) => {
    for (const event of HOOK_EVENTS) {
      for (const spec of config?.[event] ?? []) {
        if (spec && typeof spec.command === 'string' && spec.command.trim())
          hooks.push({ ...spec, event, scope });
      }
    }
  };
  add(userConfig, 'user');
  const project = projectHooksStatus(cwd);
  if (project.exists && project.trusted) add(project.config, 'project');
  return hooks;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface HookRunnerOptions {
  hooks: LoadedHook[];
  shell?: ShellInfo;
  cwd?: string;
  sessionId?: string;
  env?: Record<string, string>;
}

/** Runs the configured hooks for each event. */
export class HookRunner {
  constructor(private options: HookRunnerOptions) {}

  get hooks(): LoadedHook[] {
    return this.options.hooks;
  }

  setHooks(hooks: LoadedHook[]): void {
    this.options.hooks = hooks;
  }

  private exec(hook: LoadedHook, payload: Record<string, unknown>): Promise<RunResult> {
    const shell = this.options.shell;
    if (!shell)
      return Promise.resolve({ code: null, stdout: '', stderr: 'No shell available for hooks' });
    const { file, args, verbatim } = shellInvocation(shell, hook.command);
    const toolInput = (payload.tool_input ?? {}) as Record<string, unknown>;
    return new Promise(resolve => {
      const child = spawn(file, args, {
        cwd: this.options.cwd ?? process.cwd(),
        env: {
          ...process.env,
          ...(this.options.env ?? {}),
          SHELL_AI_EVENT: hook.event,
          SHELL_AI_TOOL: String(payload.tool_name ?? ''),
          SHELL_AI_FILE:
            typeof toolInput.path === 'string'
              ? path.resolve(this.options.cwd ?? process.cwd(), toolInput.path)
              : '',
          SHELL_AI_PROJECT_DIR: projectRoot(this.options.cwd ?? process.cwd()),
          SHELL_AI_SESSION_ID: this.options.sessionId ?? '',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        detached: process.platform !== 'win32',
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', d => (stdout += d.toString('utf8')));
      child.stderr?.on('data', d => (stderr += d.toString('utf8')));
      const timer = setTimeout(
        () => {
          stderr += `\nHook timed out after ${hook.timeout ?? 60}s`;
          killTree(child);
        },
        (hook.timeout ?? 60) * 1000
      );
      child.on('error', error => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr: error.message });
      });
      child.on('close', code => {
        clearTimeout(timer);
        resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(JSON.stringify(payload));
    });
  }

  /** Run all hooks for an event and combine their outcomes. */
  async run(event: HookEvent, payload: HookPayload): Promise<HookOutcome> {
    const hooks = this.options.hooks.filter(
      h => h.event === event && matches(h, payload.tool_name)
    );
    const outcome: HookOutcome = {};
    const feedback: string[] = [];
    for (const hook of hooks) {
      const result = await this.exec(hook, {
        event,
        session_id: this.options.sessionId,
        cwd: this.options.cwd ?? process.cwd(),
        ...payload,
      });
      let json: { decision?: string; reason?: string; additionalContext?: string } | undefined;
      if (result.stdout.startsWith('{')) {
        try {
          json = JSON.parse(result.stdout);
        } catch {
          json = undefined;
        }
      }
      if (result.code === 2 || json?.decision === 'block') {
        const reason =
          json?.reason ?? (result.stderr || `Blocked by ${event} hook: ${hook.command}`);
        if (event === 'PostToolUse') feedback.push(reason);
        else {
          outcome.block = reason;
          logger.info(`${event} hook blocked`, 'hooks', { command: hook.command, reason });
          break;
        }
      } else if (result.code !== 0) {
        logger.warn(`${event} hook failed (exit ${result.code})`, 'hooks', {
          command: hook.command,
          stderr: result.stderr,
        });
      } else {
        if (json?.decision === 'allow' || json?.decision === 'approve') outcome.allow = true;
        if (json?.additionalContext) feedback.push(json.additionalContext);
        else if (event === 'UserPromptSubmit' && result.stdout && !json)
          feedback.push(result.stdout);
      }
    }
    if (feedback.length) outcome.feedback = feedback.join('\n');
    return outcome;
  }
}
