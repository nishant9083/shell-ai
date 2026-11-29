import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { AgentTool, defineTool, fail, ok } from '../tools/tool.js';
import { toPosix, walk } from '../tools/v2/fs-utils.js';

/**
 * Repository map: the important files of a project and the symbols they define, ranked by
 * how often other files reference those symbols, rendered within a token budget. It gives
 * small-context local models an overview of the codebase without reading it.
 *
 * Symbols are found with per-language patterns (no native parser dependencies); that
 * covers top-level definitions well, which is what the map needs.
 */

export interface SymbolDef {
  name: string;
  kind: string;
  /** The definition line, trimmed. */
  signature: string;
  line: number;
}

export interface FileEntry {
  path: string;
  symbols: SymbolDef[];
  score: number;
}

interface LanguageRules {
  patterns: { kind: string; regex: RegExp }[];
}

const TS: LanguageRules = {
  patterns: [
    {
      kind: 'class',
      regex: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
    },
    { kind: 'interface', regex: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'type', regex: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/ },
    { kind: 'enum', regex: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/ },
    {
      kind: 'function',
      regex: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
    },
    { kind: 'const', regex: /^(?:export\s+)(?:const|let|var)\s+([A-Za-z_$][\w$]*)/ },
    {
      kind: 'function',
      regex:
        /^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    },
  ],
};

const RULES: Record<string, LanguageRules> = {
  '.ts': TS,
  '.tsx': TS,
  '.js': TS,
  '.jsx': TS,
  '.mjs': TS,
  '.cjs': TS,
  '.py': {
    patterns: [
      { kind: 'class', regex: /^class\s+([A-Za-z_]\w*)/ },
      { kind: 'function', regex: /^(?:async\s+)?def\s+([A-Za-z_]\w*)/ },
      { kind: 'method', regex: /^\s{4}(?:async\s+)?def\s+([A-Za-z_]\w*)/ },
    ],
  },
  '.go': {
    patterns: [
      { kind: 'func', regex: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/ },
      { kind: 'type', regex: /^type\s+([A-Za-z_]\w*)/ },
    ],
  },
  '.rs': {
    patterns: [
      { kind: 'fn', regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/ },
      { kind: 'struct', regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/ },
      { kind: 'enum', regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/ },
      { kind: 'trait', regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/ },
      { kind: 'impl', regex: /^impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([A-Za-z_]\w*)/ },
    ],
  },
  '.java': {
    patterns: [
      {
        kind: 'class',
        regex:
          /^\s*(?:public|protected|private)?\s*(?:abstract\s+|final\s+|static\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/,
      },
      {
        kind: 'method',
        regex: /^\s+(?:public|protected)\s+(?:static\s+)?(?:[\w<>[\],\s]+)\s+([a-z]\w*)\s*\(/,
      },
    ],
  },
  '.kt': {
    patterns: [
      {
        kind: 'class',
        regex:
          /^\s*(?:data\s+|sealed\s+|open\s+|abstract\s+)*(?:class|interface|object)\s+([A-Za-z_]\w*)/,
      },
      { kind: 'fun', regex: /^\s*(?:suspend\s+)?fun\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)/ },
    ],
  },
  '.cs': {
    patterns: [
      {
        kind: 'class',
        regex:
          /^\s*(?:public|internal)?\s*(?:static\s+|abstract\s+|sealed\s+|partial\s+)*(?:class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/,
      },
      {
        kind: 'method',
        regex:
          /^\s+public\s+(?:static\s+|async\s+|virtual\s+|override\s+)*[\w<>[\],?]+\s+([A-Z]\w*)\s*\(/,
      },
    ],
  },
  '.rb': {
    patterns: [
      { kind: 'class', regex: /^\s*(?:class|module)\s+([A-Z]\w*)/ },
      { kind: 'def', regex: /^\s*def\s+(?:self\.)?([a-z_]\w*[?!]?)/ },
    ],
  },
  '.php': {
    patterns: [
      {
        kind: 'class',
        regex: /^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait)\s+([A-Za-z_]\w*)/,
      },
      {
        kind: 'function',
        regex: /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?function\s+([A-Za-z_]\w*)/,
      },
    ],
  },
  '.c': {
    patterns: [{ kind: 'function', regex: /^[A-Za-z_][\w\s*]+\s\**([A-Za-z_]\w*)\s*\([^;]*$/ }],
  },
  '.h': { patterns: [{ kind: 'struct', regex: /^(?:typedef\s+)?struct\s+([A-Za-z_]\w*)/ }] },
  '.cpp': {
    patterns: [
      { kind: 'class', regex: /^\s*(?:class|struct)\s+([A-Za-z_]\w*)\s*[:{]/ },
      { kind: 'function', regex: /^[A-Za-z_][\w:<>\s*&]+\s\**&?([A-Za-z_][\w:]*)\s*\([^;]*$/ },
    ],
  },
};

const MAX_FILES = 3000;
const MAX_FILE_BYTES = 200_000;
const MAX_SYMBOLS_PER_FILE = 40;
const ENTRY_POINTS = /(^|\/)(index|main|app|server|cli|mod|lib|__init__)\.[a-z]+$/i;
const IGNORE_SYMBOLS = new Set([
  'main',
  'init',
  'constructor',
  'toString',
  'render',
  'get',
  'set',
  'run',
  'test',
]);

/** The declaration part of a definition line, without its body. */
function signatureOf(line: string, kind: string): string {
  let sig = line.trim();
  if (!['const', 'type'].includes(kind)) {
    const brace = sig.indexOf('{');
    // Keep type annotations like `: { a: string }` in parameters; cut the body brace.
    if (brace > 0 && !/[(:,<]\s*$/.test(sig.slice(0, brace))) sig = sig.slice(0, brace);
  }
  return sig
    .replace(/\s*[{:]\s*$/, '')
    .trim()
    .slice(0, 110);
}

export function extractSymbols(content: string, ext: string): SymbolDef[] {
  const rules = RULES[ext.toLowerCase()];
  if (!rules) return [];
  const symbols: SymbolDef[] = [];
  const lines = content.split(/\r?\n/);
  let inBlockComment = false;
  for (let i = 0; i < lines.length && symbols.length < MAX_SYMBOLS_PER_FILE; i++) {
    const line = lines[i];
    if (inBlockComment) {
      if (line.includes('*/')) inBlockComment = false;
      continue;
    }
    if (/^\s*\/\*/.test(line) && !line.includes('*/')) {
      inBlockComment = true;
      continue;
    }
    if (/^\s*(\/\/|#(?!\[)|\*)/.test(line)) continue;
    for (const { kind, regex } of rules.patterns) {
      const match = line.match(regex);
      if (
        match &&
        match[1] &&
        !['if', 'for', 'while', 'switch', 'return', 'catch'].includes(match[1])
      ) {
        symbols.push({ name: match[1], kind, signature: signatureOf(line, kind), line: i + 1 });
        break;
      }
    }
  }
  return symbols;
}

/** Whether a definition is part of the file's public surface (what other files can use). */
export function isPublic(sym: SymbolDef, ext: string): boolean {
  switch (ext) {
    case '.ts':
    case '.tsx':
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return /^export\b/.test(sym.signature);
    case '.go':
      return /^[A-Z]/.test(sym.name);
    case '.py':
      return !sym.name.startsWith('_');
    case '.rs':
      return /\bpub\b/.test(sym.signature) || sym.kind === 'impl';
    default:
      return !/\bprivate\b/.test(sym.signature);
  }
}

const TEST_FILE =
  /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i;

export interface RepoMapOptions {
  /** Only include files under this directory (relative to root). */
  subdir?: string;
  maxFiles?: number;
}

/** Scan a project and rank its files. */
export function buildRepoIndex(root: string, options: RepoMapOptions = {}): FileEntry[] {
  const base = options.subdir ? path.resolve(root, options.subdir) : root;
  const files: { rel: string; content: string; ext: string; mtime: number }[] = [];
  for (const entry of walk(base, { maxFiles: options.maxFiles ?? MAX_FILES })) {
    const ext = path.extname(entry.path).toLowerCase();
    if (!RULES[ext]) continue;
    try {
      const stat = fs.statSync(entry.path);
      if (stat.size > MAX_FILE_BYTES) continue;
      files.push({
        rel: toPosix(path.relative(root, entry.path)),
        content: fs.readFileSync(entry.path, 'utf8'),
        ext,
        mtime: stat.mtimeMs,
      });
    } catch {
      // unreadable; skip
    }
  }

  const defs = files.map(f => {
    const all = extractSymbols(f.content, f.ext);
    const exported = all.filter(s => isPublic(s, f.ext));
    // Show a file's public surface when it has one; otherwise its top-level definitions.
    return { ...f, symbols: exported.length ? exported : all, exported };
  });

  // Which files mention each public identifier.
  const mentionedIn = new Map<string, Set<number>>();
  const wanted = new Set(
    defs
      .flatMap(d => d.exported.map(s => s.name))
      .filter(n => n.length > 2 && !IGNORE_SYMBOLS.has(n))
  );
  defs.forEach((file, index) => {
    for (const token of new Set(file.content.match(/[A-Za-z_$][\w$]{2,}/g) ?? [])) {
      if (!wanted.has(token)) continue;
      let set = mentionedIn.get(token);
      if (!set) mentionedIn.set(token, (set = new Set()));
      set.add(index);
    }
  });

  const newest = Math.max(0, ...files.map(f => f.mtime));
  return defs
    .map((file, index) => {
      // References from other files are the main signal; entry points and recent edits help a little.
      let score = 0;
      for (const sym of file.exported) {
        const refs = mentionedIn.get(sym.name);
        if (refs) score += [...refs].filter(i => i !== index).length;
      }
      if (ENTRY_POINTS.test(file.rel)) score += 3;
      if (newest - file.mtime < 7 * 24 * 3600 * 1000) score += 1;
      score += Math.min(file.exported.length, 10) * 0.1;
      // Tests matter less for orientation than the code they test.
      if (TEST_FILE.test(file.rel)) score *= 0.2;
      return { path: file.rel, symbols: file.symbols, score };
    })
    .filter(f => f.symbols.length > 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}

/** Render ranked files within an approximate token budget (~4 chars per token). */
export function renderRepoMap(files: FileEntry[], maxTokens: number): string {
  const maxChars = maxTokens * 4;
  const out: string[] = [];
  let used = 0;
  let shown = 0;
  for (const file of files) {
    const lines = [`${file.path}:`, ...file.symbols.slice(0, 12).map(s => `  ${s.signature}`)];
    if (file.symbols.length > 12) lines.push(`  … ${file.symbols.length - 12} more`);
    const block = lines.join('\n');
    if (used + block.length > maxChars) {
      // Fit a header-only entry if possible, otherwise stop.
      if (used + file.path.length + 2 > maxChars) break;
      out.push(`${file.path}`);
      used += file.path.length + 1;
      shown++;
      continue;
    }
    out.push(block);
    used += block.length + 1;
    shown++;
  }
  const rest = files.length - shown;
  if (rest > 0) out.push(`(${rest} more files not shown; use repo_map with a path to zoom in)`);
  return out.join('\n');
}

/** Cache per project root so the map is built once per session (and stays byte-stable). */
const cache = new Map<string, { at: number; files: FileEntry[] }>();

export function getRepoIndex(root: string, maxAgeMs = Infinity): FileEntry[] {
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.files;
  const files = buildRepoIndex(root);
  cache.set(root, { at: Date.now(), files });
  return files;
}

export function clearRepoMapCache(): void {
  cache.clear();
}

/** System prompt section with the repository map. */
export function repoMapSection(root: string, maxTokens: number): string | undefined {
  if (maxTokens <= 0) return undefined;
  const files = getRepoIndex(root);
  if (files.length === 0) return undefined;
  return `# Repository map\nMost-referenced files and their top-level definitions (paths relative to ${root}):\n${renderRepoMap(files, maxTokens)}`;
}

export function createRepoMapTool(root: () => string): AgentTool {
  return defineTool({
    name: 'repo_map',
    kind: 'read',
    description:
      'Show the files of the project (or one folder) with the classes and functions they define, most important first. Use it to find where things live before reading files.',
    schema: z.object({
      path: z
        .string()
        .optional()
        .describe('Folder to map, relative to the project root (default: whole project)'),
      max_tokens: z
        .number()
        .int()
        .min(200)
        .max(8000)
        .optional()
        .describe('Size of the map (default 2000)'),
    }),
    async run({ path: sub, max_tokens }) {
      const projectRoot = root();
      if (sub && !fs.existsSync(path.resolve(projectRoot, sub)))
        return fail(`No such folder: ${sub}`);
      const files = sub ? buildRepoIndex(projectRoot, { subdir: sub }) : getRepoIndex(projectRoot);
      if (files.length === 0) return ok('No source files with recognizable definitions found.');
      return ok(renderRepoMap(files, max_tokens ?? 2000), { files: files.length });
    },
  });
}
