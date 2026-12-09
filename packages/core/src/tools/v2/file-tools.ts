import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { AgentTool, defineTool, fail, ok } from '../tool.js';

import { CheckpointStore } from './checkpoints.js';
import { FileStateTracker } from './file-state.js';
import { displayPath, isBinaryBuffer, resolvePath, walk } from './fs-utils.js';

export interface FileToolServices {
  files: FileStateTracker;
  checkpoints: CheckpointStore;
}

const DEFAULT_READ_LINES = 2000;
const MAX_LINE_CHARS = 2000;

/** Image files read_file can show to a model with vision, by extension. */
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
/** Larger images are refused: they cost a lot of context and slow local models. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Count occurrences of a literal substring. */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length))
    count++;
  return count;
}

/** Line endings of the file, so edits written with \n keep CRLF files CRLF. */
function detectEol(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function applyEol(text: string, eol: string): string {
  return eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text;
}

function lineDiffSummary(before: string, after: string): string {
  const a = before.split(/\r?\n/).length;
  const b = after.split(/\r?\n/).length;
  return b === a ? `${a} lines` : `${a} → ${b} lines`;
}

interface Edit {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

/** Apply edits in order; returns the new text or an error message. */
export function applyEdits(
  original: string,
  edits: Edit[],
  file: string
): { text: string } | { error: string } {
  const eol = detectEol(original);
  let text = original;
  for (const [i, edit] of edits.entries()) {
    const label = edits.length > 1 ? `Edit ${i + 1}: ` : '';
    if (edit.old_string === edit.new_string)
      return { error: `${label}old_string and new_string are identical.` };
    let oldStr = edit.old_string;
    let newStr = edit.new_string;
    let count = countOccurrences(text, oldStr);
    if (count === 0 && eol === '\r\n') {
      // The model usually writes \n; match against the file's CRLF.
      oldStr = applyEol(oldStr, eol);
      newStr = applyEol(newStr, eol);
      count = countOccurrences(text, oldStr);
    }
    if (count === 0) {
      return {
        error: `${label}old_string was not found in ${file}. It must match the file exactly, including whitespace and indentation. Read the file again and copy the text precisely.`,
      };
    }
    if (count > 1 && !edit.replace_all) {
      return {
        error: `${label}old_string matches ${count} places in ${file}. Include more surrounding lines to make it unique, or set replace_all to true.`,
      };
    }
    text = edit.replace_all ? text.split(oldStr).join(newStr) : text.replace(oldStr, () => newStr);
  }
  return { text };
}

const HELPER_NAME =
  /^(tmp|temp|scratch|debug|repro|try|check|run)[_-]|^(tmp|temp|scratch|debug|repro|test_?run(ner)?|run_?eval|check|try)\.|\.(tmp|bak|scratch)$/i;

/**
 * A new file in the project whose name suggests a throwaway helper (run_eval.js,
 * debug.py, tmp-notes.txt). Files inside test folders are ordinary tests.
 */
export function looksLikeHelperFile(abs: string, cwd: string, scratchDir: string): boolean {
  const inside = (dir: string) => {
    const rel = path.relative(dir, abs);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  if (inside(scratchDir) || !inside(cwd)) return false;
  const rel = path.relative(cwd, abs).split(path.sep);
  if (rel.some(part => /^(__tests__|tests?|spec|e2e|fixtures)$/i.test(part))) return false;
  return HELPER_NAME.test(path.basename(abs));
}

export function createFileTools(services: FileToolServices, scratchDir?: string): AgentTool[] {
  const { files, checkpoints } = services;

  const readFile = defineTool({
    name: 'read_file',
    kind: 'read',
    description:
      'Read a text file. Returns numbered lines ("  12\\tcode"). For large files, pass offset and limit to read a range. ' +
      'Always read a file before editing it. ' +
      'Also opens images (png, jpg, gif, webp) so you can see them, when the model supports images.',
    schema: z.object({
      path: z.string().describe('Absolute path, or relative to the working directory'),
      offset: z.number().int().min(1).optional().describe('First line to read (1-based)'),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(`Number of lines to read (default ${DEFAULT_READ_LINES})`),
    }),
    async run({ path: p, offset, limit }, ctx) {
      const abs = resolvePath(p, ctx.cwd);
      if (!fs.existsSync(abs)) return fail(`File not found: ${abs}`);
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) return fail(`${abs} is a directory. Use list_dir instead.`);
      const mime = IMAGE_TYPES[path.extname(abs).toLowerCase()];
      if (mime) {
        if (!ctx.vision)
          return fail(
            `${abs} is an image, and the current model cannot see images. ` +
              'Tell the user; they can switch to a model with vision support (/model).'
          );
        if (stat.size > MAX_IMAGE_BYTES)
          return fail(
            `${abs} is too large to show (${formatBytes(stat.size)}; the limit is ${formatBytes(MAX_IMAGE_BYTES)}).`
          );
        const data = fs.readFileSync(abs).toString('base64');
        return {
          ok: true,
          content: `Image ${abs} (${mime}, ${formatBytes(stat.size)}) is attached.`,
          display: { path: abs, image: true, bytes: stat.size },
          images: [`data:${mime};base64,${data}`],
        };
      }
      const buf = fs.readFileSync(abs);
      if (isBinaryBuffer(buf))
        return fail(`${abs} is a binary file (${stat.size} bytes) and cannot be shown as text.`);
      files.forAgent(ctx.agentId).record(abs);
      const lines = buf.toString('utf8').split(/\r?\n/);
      const start = (offset ?? 1) - 1;
      const count = limit ?? DEFAULT_READ_LINES;
      const slice = lines.slice(start, start + count);
      const width = String(start + slice.length).length;
      const body = slice
        .map((line, i) => {
          const clipped =
            line.length > MAX_LINE_CHARS
              ? `${line.slice(0, MAX_LINE_CHARS)}… [line truncated]`
              : line;
          return `${String(start + i + 1).padStart(width)}\t${clipped}`;
        })
        .join('\n');
      const more =
        start + slice.length < lines.length
          ? `\n\n[Showing lines ${start + 1}-${start + slice.length} of ${lines.length}. Use offset to read more.]`
          : '';
      if (lines.length === 1 && lines[0] === '') return ok(`${abs} is empty.`);
      return ok(body + more, { path: abs, lines: slice.length, totalLines: lines.length });
    },
  });

  const writeFile = defineTool({
    name: 'write_file',
    kind: 'write',
    description:
      'Create a new file or completely replace an existing one. Prefer edit_file for changes to existing files. ' +
      'Parent directories are created as needed.' +
      (scratchDir
        ? ` Helper scripts, test runners, notes and other throwaway files you need for your own work go in the scratch directory ${scratchDir} (no approval needed), never in the project. Only create files in the project when they are part of what the user asked for.`
        : ''),
    schema: z.object({
      path: z.string().describe('Absolute path, or relative to the working directory'),
      content: z.string().describe('The full file content'),
    }),
    async run({ path: p, content }, ctx) {
      const abs = resolvePath(p, ctx.cwd);
      const tracker = files.forAgent(ctx.agentId);
      const problem = tracker.checkWritable(abs);
      if (problem) return fail(problem);
      const existed = fs.existsSync(abs);
      const before = existed ? fs.readFileSync(abs, 'utf8') : '';
      if (ctx.turnId) checkpoints.snapshot(ctx.turnId, abs);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const text = existed ? applyEol(content, detectEol(before)) : content;
      fs.writeFileSync(abs, text, 'utf8');
      tracker.record(abs);
      const where = displayPath(abs, ctx.cwd);
      const helperNote =
        !existed && scratchDir && looksLikeHelperFile(abs, ctx.cwd, scratchDir)
          ? ` Note: ${path.basename(abs)} looks like a helper file for your own work. If the user did not ask for it, delete it from the project and use the scratch directory ${scratchDir} instead.`
          : '';
      return ok(
        existed
          ? `Replaced ${where} (${lineDiffSummary(before, text)}).`
          : `Created ${where} (${text.split(/\r?\n/).length} lines).${helperNote}`,
        { path: abs, before: existed ? before : null, after: text }
      );
    },
  });

  const editSchema = z.object({
    old_string: z
      .string()
      .describe(
        'Exact text to replace, copied from the file (include enough context to be unique)'
      ),
    new_string: z.string().describe('Replacement text'),
    replace_all: z
      .boolean()
      .optional()
      .describe('Replace every occurrence instead of requiring a unique match'),
  });

  async function editRun(p: string, edits: Edit[], ctx: Parameters<AgentTool['run']>[1]) {
    const abs = resolvePath(p, ctx.cwd);
    if (!fs.existsSync(abs))
      return fail(`File not found: ${abs}. Use write_file to create a new file.`);
    const tracker = files.forAgent(ctx.agentId);
    const problem = tracker.checkWritable(abs);
    if (problem) return fail(problem);
    const before = fs.readFileSync(abs, 'utf8');
    const result = applyEdits(before, edits, abs);
    if ('error' in result) return fail(result.error);
    if (ctx.turnId) checkpoints.snapshot(ctx.turnId, abs);
    fs.writeFileSync(abs, result.text, 'utf8');
    tracker.record(abs);
    return ok(
      `Edited ${displayPath(abs, ctx.cwd)} (${edits.length} change${edits.length === 1 ? '' : 's'}, ${lineDiffSummary(before, result.text)}).`,
      { path: abs, before, after: result.text }
    );
  }

  const editFile = defineTool({
    name: 'edit_file',
    kind: 'write',
    description:
      'Replace exact text in a file. old_string must match the file exactly (whitespace included) and be unique unless replace_all is true. ' +
      'Read the file first. For several changes to one file, use multi_edit.',
    schema: editSchema.extend({
      path: z.string().describe('Absolute path, or relative to the working directory'),
    }),
    async run({ path: p, old_string, new_string, replace_all }, ctx) {
      return editRun(p, [{ old_string, new_string, replace_all }], ctx);
    },
  });

  const multiEdit = defineTool({
    name: 'multi_edit',
    kind: 'write',
    description:
      'Apply several exact-text replacements to one file, in order. Either all succeed or none are applied. Same matching rules as edit_file.',
    schema: z.object({
      path: z.string().describe('Absolute path, or relative to the working directory'),
      edits: z.array(editSchema).min(1),
    }),
    async run({ path: p, edits }, ctx) {
      return editRun(p, edits, ctx);
    },
  });

  const listDir = defineTool({
    name: 'list_dir',
    kind: 'read',
    description:
      'List files and folders as a tree, skipping .gitignore-d files and folders like node_modules. Use depth to see deeper levels.',
    schema: z.object({
      path: z.string().optional().describe('Directory (default: working directory)'),
      depth: z.number().int().min(1).max(6).optional().describe('Levels to show (default 2)'),
    }),
    async run({ path: p, depth }, ctx) {
      const root = resolvePath(p ?? '.', ctx.cwd);
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory())
        return fail(`Not a directory: ${root}`);
      const maxDepth = depth ?? 2;
      const lines: string[] = [];
      let truncated = false;
      for (const entry of walk(root, { includeDirs: true, signal: ctx.signal, maxDepth })) {
        const level = entry.rel.split('/').length;
        if (level > maxDepth) continue;
        if (lines.length >= 500) {
          truncated = true;
          break;
        }
        lines.push(`${'  '.repeat(level - 1)}${path.basename(entry.rel)}${entry.isDir ? '/' : ''}`);
      }
      const header = `${root}${path.sep}`;
      if (lines.length === 0) return ok(`${header}\n(empty)`);
      return ok(
        `${header}\n${lines.join('\n')}${truncated ? '\n… [truncated; narrow the path or lower depth]' : ''}`
      );
    },
  });

  return [readFile, writeFile, editFile, multiEdit, listDir];
}
