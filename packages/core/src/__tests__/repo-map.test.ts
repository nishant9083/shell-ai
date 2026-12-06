import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildRepoIndex,
  clearRepoMapCache,
  createRepoMapTool,
  extractSymbols,
  isPublic,
  renderRepoMap,
  repoMapSection,
} from '../context/repo-map.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-map-'));
  clearRepoMapCache();
});

afterEach(async () => {
  await fs.remove(root);
});

describe('extractSymbols', () => {
  it('finds TypeScript definitions and skips comments', () => {
    const src = [
      '/* class Hidden {} */',
      '// function commented() {}',
      'export class UserService {',
      '  method() {}',
      '}',
      'export interface User { id: string }',
      'export type Id = string;',
      'export async function login(email: string): Promise<User> {',
      'export const MAX = 3;',
      'const helper = (x: number) => x * 2;',
      'function internal() {}',
    ].join('\n');
    const syms = extractSymbols(src, '.ts');
    expect(syms.map(s => [s.kind, s.name])).toEqual([
      ['class', 'UserService'],
      ['interface', 'User'],
      ['type', 'Id'],
      ['function', 'login'],
      ['const', 'MAX'],
      ['function', 'helper'],
      ['function', 'internal'],
    ]);
    expect(syms[3].signature).toBe('export async function login(email: string): Promise<User>');
    expect(syms.filter(s => isPublic(s, '.ts')).map(s => s.name)).toEqual(['UserService', 'User', 'Id', 'login', 'MAX']);
  });

  it('handles Python, Go and Rust', () => {
    expect(extractSymbols('class Repo:\n    def save(self):\n        pass\ndef _private():\n    pass\n', '.py').map(s => s.name)).toEqual([
      'Repo',
      'save',
      '_private',
    ]);
    expect(extractSymbols('func (s *Server) Start() error {\ntype Config struct {\nfunc helper() {}', '.go').map(s => s.name)).toEqual([
      'Start',
      'Config',
      'helper',
    ]);
    expect(extractSymbols('pub struct Pool {\npub fn new() -> Self {\nfn private() {}\nimpl Pool {', '.rs').map(s => s.name)).toEqual([
      'Pool',
      'new',
      'private',
      'Pool',
    ]);
  });

  it('ignores unknown file types', () => {
    expect(extractSymbols('anything', '.txt')).toEqual([]);
  });
});

describe('repo index', () => {
  beforeEach(() => {
    fs.outputFileSync(path.join(root, '.gitignore'), 'dist/\n');
    fs.outputFileSync(path.join(root, 'src', 'db.ts'), 'export class Database {}\nexport function connect() {}\n');
    fs.outputFileSync(path.join(root, 'src', 'users.ts'), "import { Database, connect } from './db';\nexport function listUsers() { connect(); return new Database(); }\n");
    fs.outputFileSync(path.join(root, 'src', 'orders.ts'), "import { Database } from './db';\nimport { listUsers } from './users';\nexport function listOrders() { listUsers(); return Database; }\n");
    fs.outputFileSync(path.join(root, 'src', 'db.test.ts'), "import { Database } from './db';\nexport const fixture = new Database();\n");
    fs.outputFileSync(path.join(root, 'dist', 'bundle.js'), 'export function Database() {}');
  });

  it('ranks files by how often others use their definitions', () => {
    const files = buildRepoIndex(root);
    // The test file ranks last: tests count for less than the code they test.
    expect(files.map(f => f.path)).toEqual(['src/db.ts', 'src/users.ts', 'src/orders.ts', 'src/db.test.ts']);
    expect(files.some(f => f.path.startsWith('dist/'))).toBe(false);
  });

  it('renders within a budget and notes what was left out', () => {
    const files = buildRepoIndex(root);
    const full = renderRepoMap(files, 1000);
    expect(full).toContain('src/db.ts:\n  export class Database\n  export function connect()');
    const tiny = renderRepoMap(files, 12);
    expect(tiny.length).toBeLessThan(200);
    expect(tiny).toMatch(/more files not shown/);
  });

  it('builds a prompt section and a zoomable tool', async () => {
    expect(repoMapSection(root, 500)).toContain('# Repository map');
    expect(repoMapSection(root, 0)).toBeUndefined();
    const tool = createRepoMapTool(() => root);
    const ctx = { signal: new AbortController().signal, cwd: root };
    expect((await tool.run({ path: 'src' }, ctx)).content).toContain('src/db.ts');
    expect((await tool.run({ path: 'missing' }, ctx)).ok).toBe(false);
  });
});
