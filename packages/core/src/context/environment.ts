import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { findGitRoot } from '../store/paths.js';

/**
 * What the agent needs to know about the machine: OS, shells it can choose from,
 * commands on PATH, git state, and its scratch directory.
 */

export type ShellKind = 'pwsh' | 'powershell' | 'cmd' | 'bash' | 'zsh' | 'sh' | 'fish';

export interface ShellInfo {
  /** Name the agent uses in the `shell` parameter. */
  name: ShellKind;
  path: string;
  /** Short human description, e.g. "PowerShell 7" or "Git Bash". */
  label: string;
}

export interface EnvironmentInfo {
  cwd: string;
  platform: NodeJS.Platform;
  osName: string;
  /** Default shell for commands. */
  shell: string;
  /** All shells the agent may choose from (first = default). */
  shells?: ShellInfo[];
  /** Notable commands found on PATH. */
  commands?: string[];
  /** Per-session scratch directory. */
  tempDir?: string;
  date: string;
  gitRoot?: string;
  gitBranch?: string;
}

function git(args: string[], cwd: string): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
}

function osName(platform: NodeJS.Platform): string {
  switch (platform) {
    case 'win32':
      return `Windows ${os.release()}`;
    case 'darwin':
      return `macOS (Darwin ${os.release()})`;
    case 'linux':
      return `Linux ${os.release()}`;
    default:
      return `${platform} ${os.release()}`;
  }
}

/** Find an executable on PATH without spawning a process. */
export function which(
  command: string,
  envPath = process.env.PATH ?? process.env.Path ?? ''
): string | undefined {
  const isWin = process.platform === 'win32';
  const exts = isWin
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').map(e => e.toLowerCase())
    : [''];
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(
        dir,
        isWin && !command.toLowerCase().endsWith(ext) ? command + ext : command
      );
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** Shells available on this machine, default first. */
export function detectShells(): ShellInfo[] {
  const shells: ShellInfo[] = [];
  const add = (name: ShellKind, p: string | undefined, label: string) => {
    if (p && !shells.some(s => s.name === name)) shells.push({ name, path: p, label });
  };

  if (process.platform === 'win32') {
    add('pwsh', which('pwsh'), 'PowerShell 7');
    add('powershell', which('powershell'), 'Windows PowerShell 5.1');
    add('cmd', process.env.ComSpec || which('cmd'), 'Command Prompt');
    // Git Bash. Skip System32\bash.exe, which launches WSL rather than a local shell.
    const gitBash = [
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
      path.join(
        process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
        'Git',
        'bin',
        'bash.exe'
      ),
    ].find(p => fs.existsSync(p));
    const pathBash = which('bash');
    add(
      'bash',
      gitBash ?? (pathBash && !/system32/i.test(pathBash) ? pathBash : undefined),
      'Git Bash'
    );
  } else {
    const userShell = path.basename(process.env.SHELL ?? '');
    const order: ShellKind[] = ['bash', 'zsh', 'sh', 'fish', 'pwsh'];
    if ((order as string[]).includes(userShell)) {
      order.splice(order.indexOf(userShell as ShellKind), 1);
      order.unshift(userShell as ShellKind);
    }
    const labels: Record<string, string> = {
      bash: 'Bash',
      zsh: 'Zsh',
      sh: 'POSIX sh',
      fish: 'Fish',
      pwsh: 'PowerShell 7',
    };
    for (const name of order) add(name, which(name), labels[name]);
    // fish syntax is not POSIX; keep it available but never as the default.
    if (shells[0]?.name === 'fish' && shells.length > 1) shells.push(shells.shift()!);
  }
  return shells;
}

/** Commands worth telling the agent about, if present on PATH. */
const NOTABLE_COMMANDS = [
  'git',
  'gh',
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'deno',
  'python',
  'python3',
  'pip',
  'uv',
  'poetry',
  'go',
  'cargo',
  'rustc',
  'java',
  'mvn',
  'gradle',
  'dotnet',
  'ruby',
  'php',
  'docker',
  'kubectl',
  'make',
  'cmake',
  'rg',
  'jq',
  'curl',
  'wget',
];

export function detectCommands(): string[] {
  return NOTABLE_COMMANDS.filter(c => which(c) !== undefined);
}

/** Root folder for per-session scratch directories. */
export function tempRoot(): string {
  return path.join(os.tmpdir(), 'shell-ai');
}

/** Create the scratch directory for a session and remove ones older than `maxAgeDays`. */
export function createSessionTempDir(sessionId: string, maxAgeDays = 7): string {
  const root = tempRoot();
  const dir = path.join(root, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  try {
    for (const name of fs.readdirSync(root)) {
      const full = path.join(root, name);
      if (full === dir) continue;
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
      } catch {
        // in use or already gone
      }
    }
  } catch {
    // ignore cleanup failures
  }
  return dir;
}

/**
 * Environment variables set for every command the agent runs, so tools behave
 * non-interactively (no pagers, prompts, editors or colour codes).
 */
export function agentCommandEnv(tempDir?: string): Record<string, string> {
  return {
    SHELL_AI: '1',
    ...(tempDir ? { SHELL_AI_TMPDIR: tempDir } : {}),
    CI: '1',
    TERM: 'dumb',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    GCM_INTERACTIVE: 'never',
    DEBIAN_FRONTEND: 'noninteractive',
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    npm_config_yes: 'true',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    npm_config_update_notifier: 'false',
  };
}

export interface EnvironmentOptions {
  tempDir?: string;
  /** Detect shells and commands on PATH (default true). */
  detectTools?: boolean;
}

/** Snapshot of the environment, included in the system prompt. */
export function getEnvironmentInfo(
  cwd: string = process.cwd(),
  options: EnvironmentOptions = {}
): EnvironmentInfo {
  const platform = process.platform;
  const gitRoot = findGitRoot(cwd);
  const detect = options.detectTools !== false;
  const shells = detect ? detectShells() : [];
  return {
    cwd,
    platform,
    osName: osName(platform),
    shell: shells[0]?.name ?? (platform === 'win32' ? 'cmd' : 'sh'),
    shells,
    commands: detect ? detectCommands() : [],
    tempDir: options.tempDir,
    date: new Date().toISOString().slice(0, 10),
    gitRoot,
    gitBranch: gitRoot ? git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd) : undefined,
  };
}
