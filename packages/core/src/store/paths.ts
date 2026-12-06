import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Root of all Shell AI data. Overridable for tests with SHELL_AI_HOME. */
export function shellAIHome(): string {
  return process.env.SHELL_AI_HOME || path.join(os.homedir(), '.shell-ai');
}

/** Nearest ancestor directory containing `.git`, or undefined. */
export function findGitRoot(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The directory that identifies "the project": the git root, else the directory itself. */
export function projectRoot(cwd: string): string {
  return findGitRoot(cwd) ?? path.resolve(cwd);
}

/** Per-project data directory, e.g. ~/.shell-ai/projects/shell-ai-1a2b3c4d. */
export function projectDataDir(cwd: string): string {
  const root = projectRoot(cwd);
  const normalized = process.platform === 'win32' ? root.toLowerCase() : root;
  const hash = createHash('sha1').update(normalized).digest('hex').slice(0, 8);
  const name = path.basename(root).replace(/[^\w.-]+/g, '_') || 'root';
  return path.join(shellAIHome(), 'projects', `${name}-${hash}`);
}

/** Write a file atomically: a crash never leaves it half-written. */
export function writeFileAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}

export function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}
