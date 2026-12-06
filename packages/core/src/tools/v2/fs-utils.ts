import * as fs from 'fs';
import * as path from 'path';

import ignore, { Ignore } from 'ignore';

/** Directories never worth walking into unless explicitly targeted. */
export const ALWAYS_SKIP = new Set([
  '.git',
  'node_modules',
  '.hg',
  '.svn',
  '__pycache__',
  '.venv',
  '.next',
  '.turbo',
]);

export function resolvePath(p: string, cwd: string): string {
  const expanded = p.startsWith('~')
    ? path.join(process.env.HOME || process.env.USERPROFILE || '', p.slice(1))
    : p;
  return path.resolve(cwd, expanded);
}

/** Display a path relative to cwd when it is inside it. */
export function displayPath(abs: string, cwd: string): string {
  const rel = path.relative(cwd, abs);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : abs;
}

export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
  return false;
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

interface WalkOptions {
  /** Respect .gitignore files (default true). */
  gitignore?: boolean;
  maxFiles?: number;
  signal?: AbortSignal;
  /** Include directories in the results. */
  includeDirs?: boolean;
  /** Maximum folder depth to descend (1 = only the root's entries). */
  maxDepth?: number;
}

export interface WalkEntry {
  path: string;
  /** Path relative to the walk root, with forward slashes. */
  rel: string;
  isDir: boolean;
}

/**
 * Walk a directory tree, honoring .gitignore files at every level (rules apply relative
 * to the directory that contains them).
 */
export function* walk(root: string, options: WalkOptions = {}): Generator<WalkEntry> {
  const useGitignore = options.gitignore !== false;
  const maxFiles = options.maxFiles ?? 50_000;
  let count = 0;
  type Rules = { base: string; ig: Ignore }[];

  // Depth-first, pre-order (a folder is followed by its contents), sorted by name.
  function* visit(dir: string, rules: Rules, depth: number): Generator<WalkEntry, boolean> {
    if (options.signal?.aborted) return false;
    let localRules = rules;
    if (useGitignore) {
      try {
        const text = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
        localRules = [...rules, { base: dir, ig: ignore().add(text) }];
      } catch {
        // no .gitignore here
      }
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const isDir = entry.isDirectory();
      if (isDir && ALWAYS_SKIP.has(entry.name)) continue;
      const ignored = localRules.some(({ base, ig }) => {
        const rel = toPosix(path.relative(base, full));
        return rel && ig.ignores(isDir ? `${rel}/` : rel);
      });
      if (ignored) continue;
      const rel = toPosix(path.relative(root, full));
      if (isDir) {
        if (options.includeDirs) yield { path: full, rel, isDir: true };
        if (
          depth < (options.maxDepth ?? Infinity) &&
          !(yield* visit(full, localRules, depth + 1))
        ) {
          return false;
        }
      } else if (entry.isFile()) {
        yield { path: full, rel, isDir: false };
        if (++count >= maxFiles) return false;
      }
    }
    return true;
  }

  yield* visit(root, [], 1);
}
