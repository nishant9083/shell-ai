import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { Provider } from '../provider/types.js';
import { readJsonFile, writeFileAtomic } from '../store/paths.js';
import { AgentTool, defineTool, fail, ok } from '../tools/tool.js';
import { isBinaryBuffer, toPosix, walk } from '../tools/v2/fs-utils.js';
import { logger } from '../utils/logger.js';

/**
 * Optional local semantic index: find code by meaning ("where do we retry failed
 * payments?") using an embedding model on the user's own model server.
 *
 * Files are split into overlapping line windows, embedded in batches, and stored as unit
 * vectors in the project data folder. Updates are incremental: only files whose size or
 * modification time changed are embedded again.
 */

const INDEXED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.cs',
  '.rb',
  '.php',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.swift',
  '.scala',
  '.sh',
  '.ps1',
  '.sql',
  '.md',
  '.yaml',
  '.yml',
  '.toml',
  '.vue',
  '.svelte',
  '.css',
  '.scss',
  '.html',
]);
const WINDOW = 60;
const STEP = 45;
const BATCH = 32;
const MAX_FILES = 2000;
const MAX_CHUNKS = 20_000;
const MAX_FILE_BYTES = 200_000;
const MAX_CHUNK_CHARS = 3000;

interface StoredChunk {
  start: number;
  end: number;
  vector: number[];
}

interface StoredFile {
  mtime: number;
  size: number;
  chunks: StoredChunk[];
}

interface IndexData {
  version: 1;
  model: string;
  files: Record<string, StoredFile>;
}

export interface SearchHit {
  file: string;
  start: number;
  end: number;
  score: number;
  snippet: string;
}

export interface UpdateStats {
  embedded: number;
  removed: number;
  files: number;
  chunks: number;
}

function normalize(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  // Four decimals keep the file small with no meaningful loss for ranking.
  return v.map(x => Math.round((x / norm) * 1e4) / 1e4);
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i];
  return s;
}

/** Overlapping line windows of a file. */
export function chunkLines(lines: string[]): { start: number; end: number }[] {
  if (lines.length === 0) return [];
  const chunks: { start: number; end: number }[] = [];
  for (let start = 0; start < lines.length; start += STEP) {
    const end = Math.min(lines.length, start + WINDOW);
    chunks.push({ start: start + 1, end });
    if (end === lines.length) break;
  }
  return chunks;
}

export interface SemanticIndexOptions {
  root: string;
  provider: Provider;
  model: string;
  /** Where the index is stored. */
  file: string;
}

export class SemanticIndex {
  private data: IndexData;

  constructor(private options: SemanticIndexOptions) {
    const stored = readJsonFile<IndexData | null>(options.file, null);
    // A different embedding model makes old vectors meaningless; start over.
    this.data =
      stored && stored.version === 1 && stored.model === options.model
        ? stored
        : { version: 1, model: options.model, files: {} };
  }

  get size(): { files: number; chunks: number } {
    const files = Object.values(this.data.files);
    return { files: files.length, chunks: files.reduce((n, f) => n + f.chunks.length, 0) };
  }

  /** Bring the index up to date with the files on disk. */
  async update(
    signal?: AbortSignal,
    onProgress?: (done: number, total: number) => void
  ): Promise<UpdateStats> {
    const embed = this.options.provider.embed?.bind(this.options.provider);
    if (!embed) throw new Error('The model server does not support embeddings');

    const current = new Map<string, { abs: string; mtime: number; size: number }>();
    for (const entry of walk(this.options.root, { maxFiles: MAX_FILES * 3, signal })) {
      if (!INDEXED_EXTENSIONS.has(path.extname(entry.path).toLowerCase())) continue;
      try {
        const stat = fs.statSync(entry.path);
        if (stat.size === 0 || stat.size > MAX_FILE_BYTES) continue;
        current.set(toPosix(path.relative(this.options.root, entry.path)), {
          abs: entry.path,
          mtime: stat.mtimeMs,
          size: stat.size,
        });
      } catch {
        // gone or unreadable
      }
      if (current.size >= MAX_FILES) break;
    }

    let removed = 0;
    for (const rel of Object.keys(this.data.files)) {
      if (!current.has(rel)) {
        delete this.data.files[rel];
        removed++;
      }
    }

    const stale = [...current.entries()].filter(([rel, f]) => {
      const stored = this.data.files[rel];
      return !stored || stored.mtime !== f.mtime || stored.size !== f.size;
    });

    // Collect chunks to embed.
    const pending: {
      rel: string;
      meta: { mtime: number; size: number };
      start: number;
      end: number;
      text: string;
    }[] = [];
    let budget = MAX_CHUNKS - this.size.chunks;
    for (const [rel, f] of stale) {
      const buf = fs.readFileSync(f.abs);
      if (isBinaryBuffer(buf)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (const { start, end } of chunkLines(lines)) {
        if (budget-- <= 0) break;
        const body = lines
          .slice(start - 1, end)
          .join('\n')
          .slice(0, MAX_CHUNK_CHARS);
        pending.push({
          rel,
          meta: { mtime: f.mtime, size: f.size },
          start,
          end,
          text: `${rel}\n${body}`,
        });
      }
      // Replace the file's chunks once its new embeddings arrive.
      this.data.files[rel] = { mtime: f.mtime, size: f.size, chunks: [] };
    }

    for (let i = 0; i < pending.length; i += BATCH) {
      if (signal?.aborted) throw new Error('aborted');
      const batch = pending.slice(i, i + BATCH);
      const vectors = await embed(
        this.options.model,
        batch.map(b => b.text),
        signal
      );
      batch.forEach((item, j) => {
        const vector = vectors[j];
        if (vector)
          this.data.files[item.rel].chunks.push({
            start: item.start,
            end: item.end,
            vector: normalize(vector),
          });
      });
      onProgress?.(Math.min(i + BATCH, pending.length), pending.length);
    }

    if (stale.length || removed) this.save();
    return { embedded: pending.length, removed, ...this.size };
  }

  private save(): void {
    try {
      writeFileAtomic(this.options.file, JSON.stringify(this.data));
    } catch (error) {
      logger.warn('Could not save the semantic index', 'semantic-index', error);
    }
  }

  async search(query: string, k = 8, signal?: AbortSignal): Promise<SearchHit[]> {
    const embed = this.options.provider.embed?.bind(this.options.provider);
    if (!embed) throw new Error('The model server does not support embeddings');
    const [raw] = await embed(this.options.model, [query], signal);
    if (!raw) return [];
    const q = normalize(raw);
    const scored: { file: string; chunk: StoredChunk; score: number }[] = [];
    for (const [file, stored] of Object.entries(this.data.files)) {
      for (const chunk of stored.chunks) scored.push({ file, chunk, score: dot(q, chunk.vector) });
    }
    scored.sort((a, b) => b.score - a.score);
    // At most two hits per file, so results cover more of the codebase.
    const perFile = new Map<string, number>();
    const hits: SearchHit[] = [];
    for (const s of scored) {
      if (hits.length >= k) break;
      const count = perFile.get(s.file) ?? 0;
      if (count >= 2) continue;
      perFile.set(s.file, count + 1);
      let snippet = '';
      try {
        const lines = fs.readFileSync(path.join(this.options.root, s.file), 'utf8').split(/\r?\n/);
        snippet = lines
          .slice(s.chunk.start - 1, Math.min(s.chunk.end, s.chunk.start + 11))
          .join('\n');
      } catch {
        snippet = '(file no longer readable)';
      }
      hits.push({
        file: s.file,
        start: s.chunk.start,
        end: s.chunk.end,
        score: Math.round(s.score * 1000) / 1000,
        snippet,
      });
    }
    return hits;
  }
}

export function createSemanticSearchTool(getIndex: () => SemanticIndex): AgentTool {
  return defineTool({
    name: 'semantic_search',
    kind: 'read',
    description:
      'Find code by meaning rather than exact text (e.g. "where are failed payments retried?"). Returns the best-matching file ranges. ' +
      'Use grep for exact names; use this when you do not know the names.',
    schema: z.object({
      query: z.string().min(3).describe('What you are looking for, in plain words'),
      k: z.number().int().min(1).max(20).optional().describe('Number of results (default 8)'),
    }),
    async run({ query, k }, ctx) {
      const index = getIndex();
      try {
        const stats = await index.update(ctx.signal, (done, total) =>
          ctx.emit?.({ type: 'output', text: `indexing ${done}/${total} chunks\n` })
        );
        if (stats.chunks === 0) return ok('The index is empty: no source files found.');
        const hits = await index.search(query, k ?? 8, ctx.signal);
        if (hits.length === 0) return ok('No matches.');
        return ok(
          hits
            .map(h => `${h.file}:${h.start}-${h.end} (score ${h.score})\n${h.snippet}`)
            .join('\n\n---\n\n'),
          { hits: hits.length, indexed: stats }
        );
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        return fail(
          `Semantic search failed: ${(error as Error).message}. Check that the embedding model is installed (e.g. \`ollama pull nomic-embed-text\`).`
        );
      }
    },
  });
}
