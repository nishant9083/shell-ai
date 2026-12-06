import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SemanticIndex, chunkLines, createSemanticSearchTool } from '../context/semantic-index.js';
import { OpenAICompatProvider } from '../provider/openai-compat.js';
import { Provider } from '../provider/types.js';

/** Deterministic "embedding": bag of known topic words, enough to test ranking. */
const TOPICS = ['payment', 'retry', 'login', 'password', 'email', 'database', 'render', 'button'];
function fakeEmbed(text: string): number[] {
  const lower = text.toLowerCase();
  return TOPICS.map(t => (lower.split(t).length - 1) + 0.01);
}

function fakeProvider(): Provider & { calls: number } {
  const p = {
    id: 'fake',
    baseUrl: 'fake://',
    calls: 0,
    chat: async function* () {},
    listModels: async () => [],
    getModelInfo: async (name: string) => ({ name, capabilities: { tools: true, vision: false, thinking: false } }),
    checkConnection: async () => true,
    embed: async (_model: string, texts: string[]) => {
      p.calls += texts.length;
      return texts.map(fakeEmbed);
    },
  };
  return p;
}

let root: string;
let file: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sem-'));
  file = path.join(root, '.data', 'index.json');
  fs.outputFileSync(path.join(root, '.gitignore'), '.data/\n');
  fs.outputFileSync(path.join(root, 'src', 'billing.ts'), 'export function chargeCard() {}\n// retry failed payment with backoff\nexport function retryPayment() { /* payment retry */ }\n');
  fs.outputFileSync(path.join(root, 'src', 'auth.ts'), 'export function login(email, password) {}\n// check password and email\n');
  fs.outputFileSync(path.join(root, 'src', 'ui.tsx'), 'export const Button = () => render(button);\n');
});

afterEach(async () => {
  await fs.remove(root);
});

describe('chunkLines', () => {
  it('makes overlapping windows that cover the file', () => {
    const lines = Array.from({ length: 130 }, (_, i) => `l${i}`);
    expect(chunkLines(lines)).toEqual([
      { start: 1, end: 60 },
      { start: 46, end: 105 },
      { start: 91, end: 130 },
    ]);
    expect(chunkLines([])).toEqual([]);
  });
});

describe('SemanticIndex', () => {
  it('indexes files, finds code by meaning and updates incrementally', async () => {
    const provider = fakeProvider();
    const index = new SemanticIndex({ root, provider, model: 'embed', file });
    const first = await index.update();
    expect(first).toMatchObject({ files: 3, chunks: 3, embedded: 3 });

    const hits = await index.search('where do we retry a failed payment?', 2);
    expect(hits[0].file).toBe('src/billing.ts');
    expect(hits[0].snippet).toContain('retryPayment');

    // Nothing changed: nothing is embedded again.
    const callsBefore = provider.calls;
    expect((await index.update()).embedded).toBe(0);
    expect(provider.calls).toBe(callsBefore);

    // A changed file is re-embedded; a deleted one is removed.
    fs.writeFileSync(path.join(root, 'src', 'auth.ts'), 'export function logout() {}\n// database session cleanup\n');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(root, 'src', 'auth.ts'), future, future);
    fs.removeSync(path.join(root, 'src', 'ui.tsx'));
    const second = await index.update();
    expect(second).toMatchObject({ embedded: 1, removed: 1, files: 2 });
    expect((await index.search('database cleanup', 1))[0].file).toBe('src/auth.ts');
  });

  it('persists and reloads, and starts over for a different model', async () => {
    const provider = fakeProvider();
    await new SemanticIndex({ root, provider, model: 'embed', file }).update();
    const reloaded = new SemanticIndex({ root, provider, model: 'embed', file });
    expect(reloaded.size.chunks).toBe(3);
    expect(new SemanticIndex({ root, provider, model: 'other-embed', file }).size.chunks).toBe(0);
  });

  it('works as a tool and reports progress', async () => {
    const index = new SemanticIndex({ root, provider: fakeProvider(), model: 'embed', file });
    const tool = createSemanticSearchTool(() => index);
    const emit = vi.fn();
    const result = await tool.run({ query: 'login with email and password' }, { signal: new AbortController().signal, cwd: root, emit });
    expect(result.ok).toBe(true);
    expect(result.content.split('\n')[0]).toMatch(/^src\/auth\.ts:1-/);
    expect(emit).toHaveBeenCalledWith({ type: 'output', text: 'indexing 3/3 chunks\n' });
  });

  it('explains when the server cannot embed', async () => {
    const provider = { ...fakeProvider(), embed: undefined };
    const tool = createSemanticSearchTool(() => new SemanticIndex({ root, provider, model: 'embed', file }));
    const result = await tool.run({ query: 'anything at all' }, { signal: new AbortController().signal, cwd: root });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('does not support embeddings');
  });
});

describe('OpenAI-compatible embeddings', () => {
  it('returns vectors in input order', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }), {
        status: 200,
      })) as unknown as typeof fetch;
    const provider = new OpenAICompatProvider({ baseUrl: 'http://x', fetchImpl });
    expect(await provider.embed('m', ['a', 'b'])).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });
});
