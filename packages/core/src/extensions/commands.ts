import * as fs from 'fs';
import * as path from 'path';

import YAML from 'yaml';

import { projectRoot, shellAIHome } from '../store/paths.js';
import { logger } from '../utils/logger.js';

/**
 * Custom slash commands: Markdown files whose body is a prompt template.
 *
 *   .shell-ai/commands/review.md        → /review        (project)
 *   ~/.shell-ai/commands/standup.md     → /standup       (user, every project)
 *   .shell-ai/commands/fe/component.md  → /fe:component
 *
 *   ---
 *   description: Review the staged changes
 *   argument-hint: [focus]
 *   ---
 *   Review the current git diff. Focus on: $ARGUMENTS
 *
 * Placeholders: $ARGUMENTS (everything typed after the command) and $1…$9 (words).
 * Command files never run shell commands themselves, so a cloned repository cannot
 * execute anything just because you typed one of its commands.
 */

export interface CustomCommand {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  scope: 'user' | 'project';
  file: string;
}

/** Split YAML frontmatter from a Markdown document. */
export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { data: {}, body: text };
  try {
    const data = YAML.parse(match[1]);
    return {
      data: data && typeof data === 'object' ? (data as Record<string, unknown>) : {},
      body: match[2],
    };
  } catch (error) {
    logger.warn('Invalid frontmatter', 'extensions', error);
    return { data: {}, body: match[2] };
  }
}

function* markdownFiles(dir: string, base = dir): Generator<{ file: string; rel: string }> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* markdownFiles(full, base);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      yield { file: full, rel: path.relative(base, full) };
    }
  }
}

/** Command name from a path relative to the commands folder: "fe/component.md" → "fe:component". */
export function commandNameFor(rel: string): string {
  return rel
    .replace(/\.md$/i, '')
    .split(/[\\/]/)
    .map(part => part.toLowerCase().replace(/[^a-z0-9_-]+/g, '-'))
    .join(':');
}

export function commandDirs(
  cwd: string = process.cwd()
): { dir: string; scope: 'user' | 'project' }[] {
  return [
    { dir: path.join(shellAIHome(), 'commands'), scope: 'user' },
    { dir: path.join(projectRoot(cwd), '.shell-ai', 'commands'), scope: 'project' },
  ];
}

/** `argument-hint: [focus]` is parsed by YAML as an array; turn it back into the text. */
function argumentHint(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return `[${value.join(', ')}]`;
  return undefined;
}

/** Load custom commands; project commands override user commands with the same name. */
export function loadCustomCommands(cwd: string = process.cwd()): CustomCommand[] {
  const byName = new Map<string, CustomCommand>();
  for (const { dir, scope } of commandDirs(cwd)) {
    for (const { file, rel } of markdownFiles(dir)) {
      try {
        const { data, body } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
        const name = commandNameFor(rel);
        const firstLine = body.trim().split('\n')[0]?.slice(0, 80) ?? '';
        byName.set(name, {
          name,
          description: typeof data.description === 'string' ? data.description : firstLine,
          argumentHint: argumentHint(data['argument-hint']),
          body: body.trim(),
          scope,
          file,
        });
      } catch (error) {
        logger.warn(`Could not read command ${file}`, 'extensions', error);
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Fill a command template with what the user typed after the command name. */
export function renderCommand(command: Pick<CustomCommand, 'body'>, args: string): string {
  const words = args.trim() ? args.trim().split(/\s+/) : [];
  let out = command.body.replace(/\$ARGUMENTS/g, args.trim());
  out = out.replace(/\$([1-9])/g, (_m, n: string) => words[Number(n) - 1] ?? '');
  // Templates without placeholders still receive the arguments.
  if (args.trim() && !/\$ARGUMENTS|\$[1-9]/.test(command.body)) out = `${out}\n\n${args.trim()}`;
  return out;
}
