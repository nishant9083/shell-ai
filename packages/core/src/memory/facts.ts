import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { projectDataDir, readJsonFile, shellAIHome, writeFileAtomic } from '../store/paths.js';
import { logger, redactString } from '../utils/logger.js';

/**
 * Fact memory: short, durable facts about the user and each project (preferences,
 * conventions, commands, gotchas). Stored per scope as JSON, searched with BM25, and the
 * relevant ones are added to each turn.
 */

export type FactCategory = 'preference' | 'convention' | 'command' | 'gotcha' | 'note';
export type FactScope = 'user' | 'project';
export const FACT_CATEGORIES: FactCategory[] = [
  'preference',
  'convention',
  'command',
  'gotcha',
  'note',
];

export interface Fact {
  id: string;
  content: string;
  category: FactCategory;
  scope: FactScope;
  source: 'user' | 'agent' | 'migrated';
  createdAt: string;
  lastUsedAt?: string;
}

export interface AddFactInput {
  content: string;
  category?: FactCategory;
  scope?: FactScope;
  source?: Fact['source'];
}

export type AddFactResult =
  | { ok: true; fact: Fact; duplicate: boolean }
  | { ok: false; error: string };

const MAX_FACT_CHARS = 500;
const MAX_FACTS_PER_SCOPE = 300;
const STOPWORDS = new Set(
  'a an and are as at be by for from has have how i in is it its of on or that the this to was were what when where which who will with you your'.split(
    ' '
  )
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_./-]+/g) ?? [])
    .flatMap(token => [token, ...token.split(/[./_-]+/)])
    .filter(t => t.length > 1 && !STOPWORDS.has(t));
}

function jaccard(a: string[], b: string[]): number {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 1;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/** Okapi BM25 ranking of documents for a query. Returns indices with scores > 0. */
export function bm25(
  query: string,
  docs: string[],
  k1 = 1.2,
  b = 0.75
): { index: number; score: number }[] {
  const q = [...new Set(tokenize(query))];
  const tokenized = docs.map(tokenize);
  const avgLen = tokenized.reduce((n, d) => n + d.length, 0) / (tokenized.length || 1);
  const df = new Map<string, number>();
  for (const doc of tokenized) for (const t of new Set(doc)) df.set(t, (df.get(t) ?? 0) + 1);

  return tokenized
    .map((doc, index) => {
      let score = 0;
      for (const term of q) {
        const tf = doc.filter(t => t === term).length;
        if (tf === 0) continue;
        const n = df.get(term) ?? 0;
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
        score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / (avgLen || 1)));
      }
      return { index, score };
    })
    .filter(r => r.score > 0)
    .sort((x, y) => y.score - x.score);
}

export interface FactStoreOptions {
  /** Directory for user-scope facts (default ~/.shell-ai). */
  userDir?: string;
  /** Directory for project-scope facts (default ~/.shell-ai/projects/<project>). */
  projectDir?: string;
  cwd?: string;
}

export class FactStore {
  private files: Record<FactScope, string>;
  private facts: Record<FactScope, Fact[]>;

  constructor(options: FactStoreOptions = {}) {
    const cwd = options.cwd ?? process.cwd();
    this.files = {
      user: path.join(options.userDir ?? shellAIHome(), 'facts.json'),
      project: path.join(options.projectDir ?? projectDataDir(cwd), 'facts.json'),
    };
    this.facts = {
      user: readJsonFile<Fact[]>(this.files.user, []),
      project: readJsonFile<Fact[]>(this.files.project, []),
    };
  }

  private save(scope: FactScope): void {
    try {
      writeFileAtomic(this.files[scope], JSON.stringify(this.facts[scope], null, 2));
    } catch (error) {
      logger.error(`Failed to save ${scope} facts`, 'memory', error);
    }
  }

  list(scope?: FactScope): Fact[] {
    return scope ? [...this.facts[scope]] : [...this.facts.project, ...this.facts.user];
  }

  get(id: string): Fact | undefined {
    return this.list().find(f => f.id === id || f.id.startsWith(id));
  }

  add(input: AddFactInput): AddFactResult {
    const content = input.content.trim().replace(/\s+/g, ' ');
    if (!content) return { ok: false, error: 'Memory content is empty.' };
    if (content.length > MAX_FACT_CHARS) {
      return { ok: false, error: `Keep memories short (under ${MAX_FACT_CHARS} characters).` };
    }
    if (redactString(content) !== content) {
      return {
        ok: false,
        error: 'This looks like it contains a secret; secrets are never stored.',
      };
    }

    const scope = input.scope ?? 'project';
    const tokens = tokenize(content);
    const existing = this.facts[scope].find(f => jaccard(tokenize(f.content), tokens) >= 0.8);
    if (existing) {
      existing.content = content;
      existing.lastUsedAt = new Date().toISOString();
      if (input.category) existing.category = input.category;
      this.save(scope);
      return { ok: true, fact: existing, duplicate: true };
    }

    const fact: Fact = {
      id: randomUUID().slice(0, 8),
      content,
      category: input.category ?? 'note',
      scope,
      source: input.source ?? 'user',
      createdAt: new Date().toISOString(),
    };
    this.facts[scope].push(fact);
    if (this.facts[scope].length > MAX_FACTS_PER_SCOPE) {
      // Drop the least recently used facts first.
      this.facts[scope].sort((a, b) =>
        (b.lastUsedAt ?? b.createdAt).localeCompare(a.lastUsedAt ?? a.createdAt)
      );
      this.facts[scope] = this.facts[scope].slice(0, MAX_FACTS_PER_SCOPE);
    }
    this.save(scope);
    return { ok: true, fact, duplicate: false };
  }

  remove(id: string): Fact | undefined {
    for (const scope of ['project', 'user'] as FactScope[]) {
      const index = this.facts[scope].findIndex(f => f.id === id || f.id.startsWith(id));
      if (index >= 0) {
        const [removed] = this.facts[scope].splice(index, 1);
        this.save(scope);
        return removed;
      }
    }
    return undefined;
  }

  search(query: string, limit = 8): Fact[] {
    const all = this.list();
    return bm25(
      query,
      all.map(f => `${f.category} ${f.content}`)
    )
      .slice(0, limit)
      .map(r => all[r.index]);
  }

  /**
   * Facts to include with a turn: everything when the store is small, otherwise
   * preferences plus the facts most relevant to the input.
   */
  relevant(query: string, maxFacts = 12, maxChars = 3000): Fact[] {
    const all = this.list();
    const totalChars = all.reduce((n, f) => n + f.content.length, 0);
    let chosen: Fact[];
    if (all.length <= maxFacts && totalChars <= maxChars) {
      chosen = all;
    } else {
      const prefs = all.filter(f => f.category === 'preference').slice(0, 4);
      const hits = this.search(query, maxFacts).filter(f => !prefs.includes(f));
      chosen = [...prefs, ...hits].slice(0, maxFacts);
    }
    let used = 0;
    chosen = chosen.filter(f => (used += f.content.length) <= maxChars);
    this.markUsed(chosen);
    return chosen;
  }

  private markUsed(facts: Fact[]): void {
    if (facts.length === 0) return;
    const now = new Date().toISOString();
    const scopes = new Set<FactScope>();
    for (const f of facts) {
      f.lastUsedAt = now;
      scopes.add(f.scope);
    }
    scopes.forEach(scope => this.save(scope));
  }

  /** One-time import of v1 `memory.json` entries as user notes. */
  migrateLegacy(legacyFile = path.join(shellAIHome(), 'memory.json')): number {
    if (!fs.existsSync(legacyFile)) return 0;
    try {
      const items = JSON.parse(fs.readFileSync(legacyFile, 'utf8')) as {
        content?: string;
        type?: string;
      }[];
      let imported = 0;
      for (const item of items.slice(0, 100)) {
        if (typeof item.content !== 'string' || item.type === 'conversation') continue;
        const result = this.add({
          content: item.content.slice(0, MAX_FACT_CHARS),
          scope: 'user',
          source: 'migrated',
        });
        if (result.ok && !result.duplicate) imported++;
      }
      fs.renameSync(legacyFile, `${legacyFile}.migrated`);
      logger.info(`Imported ${imported} memories from ${legacyFile}`, 'memory');
      return imported;
    } catch (error) {
      logger.warn(`Could not migrate ${legacyFile}`, 'memory', error);
      return 0;
    }
  }
}

/** Render facts for inclusion in a prompt. */
export function formatFacts(facts: Fact[]): string {
  return facts.map(f => `- [${f.category}] ${f.content}`).join('\n');
}

let defaultStore: FactStore | null = null;

/** Shared store for the current working directory. */
export function getFactStore(): FactStore {
  if (!defaultStore) {
    defaultStore = new FactStore();
    defaultStore.migrateLegacy();
  }
  return defaultStore;
}

/** Replace the shared store (tests, or after changing directory). */
export function setFactStore(store: FactStore | null): void {
  defaultStore = store;
}
