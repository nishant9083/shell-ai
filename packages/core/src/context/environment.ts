import { execFileSync } from 'child_process';
import * as os from 'os';

import { findGitRoot } from '../store/paths.js';

export interface EnvironmentInfo {
  cwd: string;
  platform: NodeJS.Platform;
  osName: string;
  /** Shell that the shell tool runs commands in. */
  shell: string;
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

/** Snapshot of the environment, included in the system prompt. */
export function getEnvironmentInfo(cwd: string = process.cwd()): EnvironmentInfo {
  const platform = process.platform;
  const gitRoot = findGitRoot(cwd);
  return {
    cwd,
    platform,
    osName: osName(platform),
    // child_process.exec uses cmd.exe on Windows and /bin/sh elsewhere.
    shell: platform === 'win32' ? 'cmd.exe' : '/bin/sh',
    date: new Date().toISOString().slice(0, 10),
    gitRoot,
    gitBranch: gitRoot ? git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd) : undefined,
  };
}
