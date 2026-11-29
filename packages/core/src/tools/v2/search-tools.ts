import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { minimatch } from 'minimatch';
import { z } from 'zod';

import { which } from '../../context/environment.js';
import { AgentTool, defineTool, fail, ok } from '../tool.js';

import { ALWAYS_SKIP, displayPath, isBinaryBuffer, resolvePath, walk } from './fs-utils.js';

const MAX_GLOB_RESULTS = 200;
const MAX_GREP_LINES = 300;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function matchesGlob(rel: string, pattern: string): boolean {
  // Patterns without a slash match file names anywhere ("*.ts"), like most tools.
  return minimatch(rel, pattern, {
    dot: true,
    matchBase: !pattern.includes('/'),
    nocase: process.platform === 'win32',
  });
}

type GrepMode = 'content' | 'files' | 'count';

interface GrepArgs {
  pattern: string;
  root: string;
  glob?: string;
  ignoreCase: boolean;
  mode: GrepMode;
  context: number;
  signal: AbortSignal;
}

/** Search with ripgrep. Returns undefined if rg is unavailable or fails to start. */
async function ripgrep(args: GrepArgs): Promise<string[] | undefined> {
  const rg = which('rg');
  if (!rg) return undefined;
  // --no-require-git: honor .gitignore even outside a git repository, like the JS fallback.
  const argv = [
    '--no-heading',
    '--color',
    'never',
    '--no-require-git',
    '--max-columns',
    '400',
    '--max-columns-preview',
  ];
  // Same folders the JS walker always skips (node_modules, .git, …), even without a .gitignore rule.
  for (const skip of ALWAYS_SKIP) argv.push('-g', `!${skip}`);
  if (args.ignoreCase) argv.push('-i');
  if (args.glob) argv.push('-g', args.glob);
  if (args.mode === 'files') argv.push('-l');
  else if (args.mode === 'count') argv.push('-c');
  else {
    argv.push('-n');
    if (args.context > 0) argv.push('-C', String(args.context));
  }
  argv.push('-e', args.pattern, '--', args.root);
  return new Promise(resolve => {
    execFile(
      rg,
      argv,
      { maxBuffer: 20 * 1024 * 1024, signal: args.signal, windowsHide: true },
      (error, stdout) => {
        const code = (error as { code?: number } | null)?.code;
        if (error && code !== 1) return resolve(undefined); // 1 = no matches
        resolve(stdout.split(/\r?\n/).filter(Boolean));
      }
    );
  });
}

/** Pure-JS fallback search honoring .gitignore. */
function jsGrep(args: GrepArgs): string[] {
  let regex: RegExp;
  try {
    regex = new RegExp(args.pattern, args.ignoreCase ? 'i' : '');
  } catch (error) {
    throw new Error(`Invalid regular expression: ${(error as Error).message}`);
  }
  const out: string[] = [];
  const isFile = fs.existsSync(args.root) && fs.statSync(args.root).isFile();
  const files = isFile
    ? [{ path: args.root, rel: args.root }]
    : [...walk(args.root, { signal: args.signal })].filter(
        e => !args.glob || matchesGlob(e.rel, args.glob)
      );
  for (const file of files) {
    if (args.signal.aborted || out.length > MAX_GREP_LINES * 2) break;
    let buf: Buffer;
    try {
      if (fs.statSync(file.path).size > MAX_FILE_BYTES) continue;
      buf = fs.readFileSync(file.path);
    } catch {
      continue;
    }
    if (isBinaryBuffer(buf)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    const hits = lines.flatMap((line, i) => (regex.test(line) ? [i] : []));
    if (hits.length === 0) continue;
    if (args.mode === 'files') out.push(file.path);
    else if (args.mode === 'count') out.push(`${file.path}:${hits.length}`);
    else {
      const shown = new Set<number>();
      for (const hit of hits) {
        for (
          let i = Math.max(0, hit - args.context);
          i <= Math.min(lines.length - 1, hit + args.context);
          i++
        ) {
          if (shown.has(i)) continue;
          shown.add(i);
          out.push(
            `${file.path}${i === hit ? ':' : '-'}${i + 1}${i === hit ? ':' : '-'}${lines[i].slice(0, 400)}`
          );
        }
      }
    }
  }
  return out;
}

export function createSearchTools(): AgentTool[] {
  const glob = defineTool({
    name: 'glob',
    kind: 'read',
    description:
      'Find files by name pattern, e.g. "**/*.test.ts" or "*.md" (patterns without "/" match anywhere). ' +
      'Skips .gitignore-d files. Results are sorted by most recently modified.',
    schema: z.object({
      pattern: z.string().describe('Glob pattern'),
      path: z.string().optional().describe('Directory to search (default: working directory)'),
    }),
    async run({ pattern, path: p }, ctx) {
      const root = resolvePath(p ?? '.', ctx.cwd);
      if (!fs.existsSync(root)) return fail(`Directory not found: ${root}`);
      const matches = [...walk(root, { signal: ctx.signal })]
        .filter(e => matchesGlob(e.rel, pattern))
        .map(e => ({ path: e.path, mtime: fs.statSync(e.path).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (matches.length === 0) return ok(`No files match ${pattern} under ${root}.`);
      const shown = matches.slice(0, MAX_GLOB_RESULTS).map(m => displayPath(m.path, ctx.cwd));
      const more =
        matches.length > shown.length
          ? `\n… and ${matches.length - shown.length} more; narrow the pattern.`
          : '';
      return ok(`${shown.join('\n')}${more}`, { count: matches.length });
    },
  });

  const grep = defineTool({
    name: 'grep',
    kind: 'read',
    description:
      'Search file contents with a regular expression (ripgrep syntax). Skips .gitignore-d and binary files. ' +
      'Use output_mode "files" to list matching files, "count" for counts, or "content" (default) for matching lines with line numbers.',
    schema: z.object({
      pattern: z.string().describe('Regular expression, e.g. "function\\s+login" or "TODO"'),
      path: z.string().optional().describe('File or directory (default: working directory)'),
      glob: z.string().optional().describe('Only search files matching this glob, e.g. "*.ts"'),
      ignore_case: z.boolean().optional(),
      output_mode: z.enum(['content', 'files', 'count']).optional(),
      context: z
        .number()
        .int()
        .min(0)
        .max(10)
        .optional()
        .describe('Lines of context around each match'),
    }),
    async run({ pattern, path: p, glob: g, ignore_case, output_mode, context }, ctx) {
      const root = resolvePath(p ?? '.', ctx.cwd);
      if (!fs.existsSync(root)) return fail(`Path not found: ${root}`);
      const args: GrepArgs = {
        pattern,
        root,
        glob: g,
        ignoreCase: !!ignore_case,
        mode: output_mode ?? 'content',
        context: context ?? 0,
        signal: ctx.signal,
      };
      const lines = (await ripgrep(args)) ?? jsGrep(args);
      if (lines.length === 0) return ok(`No matches for /${pattern}/ in ${root}.`);
      // Show paths relative to the working directory when they are inside it.
      const prefix = ctx.cwd.endsWith(path.sep) ? ctx.cwd : ctx.cwd + path.sep;
      const rel = lines.map(line => (line.startsWith(prefix) ? line.slice(prefix.length) : line));
      const shown = rel.slice(0, MAX_GREP_LINES);
      const more =
        rel.length > shown.length
          ? `\n… ${rel.length - shown.length} more lines; narrow the pattern or path.`
          : '';
      return ok(`${shown.join('\n')}${more}`, { matches: lines.length });
    },
  });

  return [glob, grep];
}
