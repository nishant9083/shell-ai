import * as fs from 'fs';
import * as path from 'path';

import { projectRoot, shellAIHome } from '../store/paths.js';

/**
 * Project instruction files ("instruction memory"): AGENTS.md / SHELLAI.md loaded from
 * the user's Shell AI folder and from the project root down to the working directory.
 * They are always included in the system prompt, within a size cap.
 */

export const INSTRUCTION_FILENAMES = ['AGENTS.md', 'SHELLAI.md'];
const MAX_FILE_CHARS = 8000;
const MAX_TOTAL_CHARS = 16000;

export interface InstructionFile {
  path: string;
  scope: 'user' | 'project';
  content: string;
  truncated: boolean;
}

function readInstruction(file: string, scope: InstructionFile['scope']): InstructionFile | null {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return null;
    const truncated = raw.length > MAX_FILE_CHARS;
    return {
      path: file,
      scope,
      content: truncated ? raw.slice(0, MAX_FILE_CHARS) : raw,
      truncated,
    };
  } catch {
    return null;
  }
}

/** Directories from the project root down to cwd (inclusive). */
function directoryChain(root: string, cwd: string): string[] {
  const rel = path.relative(root, cwd);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return [cwd];
  const parts = rel ? rel.split(path.sep) : [];
  return [root, ...parts.map((_, i) => path.join(root, ...parts.slice(0, i + 1)))];
}

export function discoverInstructions(cwd: string = process.cwd()): InstructionFile[] {
  const found: InstructionFile[] = [];
  for (const name of INSTRUCTION_FILENAMES) {
    const file = readInstruction(path.join(shellAIHome(), name), 'user');
    if (file) found.push(file);
  }
  for (const dir of directoryChain(projectRoot(cwd), path.resolve(cwd))) {
    for (const name of INSTRUCTION_FILENAMES) {
      const file = readInstruction(path.join(dir, name), 'project');
      if (file) found.push(file);
    }
  }

  // Keep within the total budget; files closer to cwd are more specific, so keep those.
  let total = 0;
  const kept: InstructionFile[] = [];
  for (const file of [...found].reverse()) {
    if (total + file.content.length > MAX_TOTAL_CHARS) continue;
    total += file.content.length;
    kept.unshift(file);
  }
  return kept;
}

/** The file `#` notes and /init write to: AGENTS.md at the project root. */
export function projectInstructionPath(cwd: string = process.cwd()): string {
  return path.join(projectRoot(cwd), 'AGENTS.md');
}

/** Append a bullet to the project's AGENTS.md, creating it if needed. */
export function appendProjectInstruction(note: string, cwd: string = process.cwd()): string {
  const file = projectInstructionPath(cwd);
  const exists = fs.existsSync(file);
  const prefix = exists
    ? fs.readFileSync(file, 'utf8').endsWith('\n')
      ? ''
      : '\n'
    : '# Project notes\n\n';
  fs.appendFileSync(file, `${prefix}- ${note.trim()}\n`, 'utf8');
  return file;
}
