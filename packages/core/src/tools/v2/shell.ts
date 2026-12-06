import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';

import { z } from 'zod';

import { ShellInfo, ShellKind } from '../../context/environment.js';
import { AgentTool, ToolResult, defineTool, fail, ok, truncateOutput } from '../tool.js';

import { resolvePath } from './fs-utils.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_BACKGROUND_BUFFER = 1_000_000;
const RESULT_OUTPUT_CHARS = 30_000;

/** Command line for running `command` in the given shell. */
export function shellInvocation(
  shell: ShellInfo,
  command: string,
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[]; verbatim?: boolean } {
  switch (shell.name) {
    case 'pwsh':
    case 'powershell': {
      // UTF-8 output, no progress bars, and a real exit code for native commands and cmdlet errors.
      const script = [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'",
        command,
        '$__ok = $?; if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; if (-not $__ok) { exit 1 }',
      ].join('\n');
      const args = ['-NoProfile', '-NonInteractive'];
      if (platform === 'win32') args.push('-ExecutionPolicy', 'Bypass');
      args.push('-Command', script);
      return { file: shell.path, args };
    }
    case 'cmd':
      // /s /c "<cmd>" keeps quoting intact; chcp 65001 switches output to UTF-8.
      return {
        file: shell.path,
        args: ['/d', '/s', '/c', `"chcp 65001 >nul & ${command}"`],
        verbatim: true,
      };
    default:
      return { file: shell.path, args: ['-c', command] };
  }
}

/** Kill a process and everything it started. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** Keeps the start and the end of a long stream of output. */
class OutputBuffer {
  private head = '';
  private tail = '';
  private dropped = 0;
  constructor(
    private headMax = RESULT_OUTPUT_CHARS * 0.4,
    private tailMax = RESULT_OUTPUT_CHARS * 0.6
  ) {}

  push(text: string): void {
    if (this.head.length < this.headMax) {
      const take = this.headMax - this.head.length;
      this.head += text.slice(0, take);
      text = text.slice(take);
    }
    if (!text) return;
    this.tail += text;
    if (this.tail.length > this.tailMax) {
      this.dropped += this.tail.length - this.tailMax;
      this.tail = this.tail.slice(-this.tailMax);
    }
  }

  toString(): string {
    return this.dropped > 0
      ? `${this.head}\n\n… [${this.dropped} characters of output omitted] …\n\n${this.tail}`
      : this.head + this.tail;
  }
}

interface BackgroundJob {
  id: string;
  command: string;
  shell: ShellKind;
  child: ChildProcess;
  output: string;
  readOffset: number;
  exitCode: number | null;
  startedAt: number;
}

export interface ShellManagerOptions {
  shells: ShellInfo[];
  /** Extra environment variables for every command. */
  env?: Record<string, string>;
}

export interface RunResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  durationMs: number;
}

/** Runs commands in the user's shells and tracks background jobs. */
export class ShellManager {
  readonly shells: ShellInfo[];
  private env: Record<string, string>;
  private jobs = new Map<string, BackgroundJob>();
  private nextJob = 1;

  constructor(options: ShellManagerOptions) {
    this.shells = options.shells;
    this.env = options.env ?? {};
  }

  getShell(name?: string): ShellInfo | undefined {
    return name ? this.shells.find(s => s.name === name) : this.shells[0];
  }

  private spawn(shell: ShellInfo, command: string, cwd: string): ChildProcess {
    const { file, args, verbatim } = shellInvocation(shell, command);
    return spawn(file, args, {
      cwd,
      env: { ...process.env, ...this.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
      // Own process group on POSIX so the whole tree can be killed.
      detached: process.platform !== 'win32',
    });
  }

  run(
    shell: ShellInfo,
    command: string,
    options: {
      cwd: string;
      timeoutMs: number;
      signal: AbortSignal;
      onOutput?: (text: string) => void;
    }
  ): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const buffer = new OutputBuffer();
      let timedOut = false;
      let child: ChildProcess;
      try {
        child = this.spawn(shell, command, options.cwd);
      } catch (error) {
        return reject(error);
      }
      const onData = (data: Buffer) => {
        const text = data.toString('utf8');
        buffer.push(text);
        options.onOutput?.(text);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, options.timeoutMs);
      const onAbort = () => killTree(child);
      options.signal.addEventListener('abort', onAbort, { once: true });
      child.on('error', error => {
        clearTimeout(timer);
        options.signal.removeEventListener('abort', onAbort);
        reject(error);
      });
      child.on('close', code => {
        clearTimeout(timer);
        options.signal.removeEventListener('abort', onAbort);
        resolve({
          exitCode: code,
          output: buffer.toString(),
          timedOut,
          durationMs: Date.now() - started,
        });
      });
    });
  }

  startBackground(shell: ShellInfo, command: string, cwd: string): BackgroundJob {
    const child = this.spawn(shell, command, cwd);
    const job: BackgroundJob = {
      id: `bg${this.nextJob++}`,
      command,
      shell: shell.name,
      child,
      output: '',
      readOffset: 0,
      exitCode: null,
      startedAt: Date.now(),
    };
    const onData = (data: Buffer) => {
      job.output += data.toString('utf8');
      if (job.output.length > MAX_BACKGROUND_BUFFER) {
        const cut = job.output.length - MAX_BACKGROUND_BUFFER;
        job.output = job.output.slice(cut);
        job.readOffset = Math.max(0, job.readOffset - cut);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('close', code => {
      job.exitCode = code ?? -1;
    });
    child.on('error', error => {
      job.output += `\n[failed to start: ${error.message}]`;
      job.exitCode = -1;
    });
    this.jobs.set(job.id, job);
    return job;
  }

  getJob(id: string): BackgroundJob | undefined {
    return this.jobs.get(id);
  }

  listJobs(): BackgroundJob[] {
    return [...this.jobs.values()];
  }

  /** Output produced since the last read. */
  readNew(job: BackgroundJob): string {
    const text = job.output.slice(job.readOffset);
    job.readOffset = job.output.length;
    return text;
  }

  /** Stop a job and wait (up to 5s) for it to exit. Returns false for unknown ids. */
  async kill(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    await this.stop(job);
    return true;
  }

  private stop(job: BackgroundJob, timeoutMs = 5000): Promise<void> {
    if (job.exitCode !== null) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(resolve, timeoutMs);
      job.child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      killTree(job.child);
    });
  }

  /** Stop all background jobs. Await it when possible; on process exit it is fire-and-forget. */
  killAll(): Promise<void> {
    return Promise.all([...this.jobs.values()].map(job => this.stop(job))).then(() => undefined);
  }
}

function formatRun(result: RunResult, command: string, timeoutMs: number): ToolResult {
  const status = result.timedOut
    ? `Timed out after ${Math.round(timeoutMs / 1000)}s and was stopped. For long-running commands use run_in_background.`
    : `Exit code: ${result.exitCode ?? 'unknown'}`;
  const body = result.output.trim() ? `\n${result.output.trimEnd()}` : '\n(no output)';
  const content = truncateOutput(`${status} (${(result.durationMs / 1000).toFixed(1)}s)${body}`);
  const success = !result.timedOut && result.exitCode === 0;
  return {
    ok: success,
    error: success ? undefined : result.timedOut ? 'timed out' : `exit code ${result.exitCode}`,
    content,
    display: {
      command,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
    },
  };
}

export function createShellTools(manager: ShellManager): AgentTool[] {
  const names = manager.shells.map(s => s.name);
  const shellEnum = names.length > 0 ? z.enum(names as [ShellKind, ...ShellKind[]]) : z.string();
  const choices = manager.shells.map(s => `${s.name} (${s.label})`).join(', ');

  const shell = defineTool({
    name: 'shell',
    kind: 'exec',
    description:
      `Run a command in a shell and return its output and exit code. Available shells: ${choices || 'none detected'}; ` +
      `default ${names[0] ?? 'none'}. Pick the shell whose syntax you are writing. Commands are non-interactive (no stdin). ` +
      'Use run_in_background for servers, watchers and anything long-running, then check it with shell_output.',
    schema: z.object({
      command: z.string().min(1).describe('The command to run'),
      shell: shellEnum.optional().describe(`Shell to use (default ${names[0] ?? 'system'})`),
      workdir: z
        .string()
        .optional()
        .describe('Working directory (default: the session working directory)'),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe(`Timeout in ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS})`),
      run_in_background: z
        .boolean()
        .optional()
        .describe('Start the command and return immediately with a job id'),
      description: z.string().optional().describe('Five to ten words on what this command does'),
    }),
    async run({ command, shell: shellName, workdir, timeout_ms, run_in_background }, ctx) {
      const info = manager.getShell(shellName);
      if (!info)
        return fail(
          `Shell "${shellName}" is not available. Available: ${names.join(', ') || 'none'}.`
        );
      const cwd = workdir ? resolvePath(workdir, ctx.cwd) : ctx.cwd;
      if (!fs.existsSync(cwd)) return fail(`Working directory does not exist: ${cwd}`);

      if (run_in_background) {
        const job = manager.startBackground(info, command, cwd);
        await new Promise(r => setTimeout(r, 1500)); // catch immediate failures
        const early = manager.readNew(job);
        const state = job.exitCode === null ? 'running' : `exited with code ${job.exitCode}`;
        return ok(
          `Started background job ${job.id} in ${info.name} (${state}). Check it with shell_output({"id": "${job.id}"}); stop it with shell_kill.` +
            (early.trim() ? `\nFirst output:\n${early.trimEnd()}` : ''),
          { jobId: job.id }
        );
      }

      const timeoutMs = timeout_ms ?? DEFAULT_TIMEOUT_MS;
      const result = await manager.run(info, command, {
        cwd,
        timeoutMs,
        signal: ctx.signal,
        onOutput: text => ctx.emit?.({ type: 'output', text }),
      });
      if (ctx.signal.aborted) throw new Error('aborted');
      return formatRun(result, command, timeoutMs);
    },
  });

  const shellOutput = defineTool({
    name: 'shell_output',
    kind: 'read',
    description:
      'Get new output from a background job started with shell(run_in_background: true), and whether it is still running.',
    schema: z.object({
      id: z.string().describe('Job id, e.g. "bg1"'),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(30_000)
        .optional()
        .describe('Wait this long for more output first'),
    }),
    async run({ id, wait_ms }) {
      const job = manager.getJob(id);
      if (!job) {
        const known = manager
          .listJobs()
          .map(j => j.id)
          .join(', ');
        return fail(`No background job ${id}.${known ? ` Known jobs: ${known}.` : ''}`);
      }
      if (wait_ms && job.exitCode === null) await new Promise(r => setTimeout(r, wait_ms));
      const text = manager.readNew(job);
      const state = job.exitCode === null ? 'running' : `exited with code ${job.exitCode}`;
      const runtime = ((Date.now() - job.startedAt) / 1000).toFixed(0);
      return ok(
        `Job ${id} (${job.command}) is ${state} after ${runtime}s.\n${text.trim() ? text.trimEnd() : '(no new output)'}`
      );
    },
  });

  const shellKill = defineTool({
    name: 'shell_kill',
    kind: 'meta',
    description: 'Stop a background job started with shell(run_in_background: true).',
    schema: z.object({ id: z.string().describe('Job id, e.g. "bg1"') }),
    async run({ id }) {
      return (await manager.kill(id)) ? ok(`Stopped job ${id}.`) : fail(`No background job ${id}.`);
    },
  });

  return [shell, shellOutput, shellKill];
}
