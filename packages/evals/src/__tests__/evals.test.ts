import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { describe, expect, it } from 'vitest';
import { which } from '@shell-ai/core';

import { checkAnswer, runTask, summarize, summaryMarkdown } from '../runner.js';
import { EvalTask, TASKS } from '../tasks.js';
import { MockProvider, call, done, text } from '../../../core/src/__tests__/helpers.js';

/** Known-good solutions: file overrides (or an answer) that must make each task pass. */
const SOLUTIONS: Record<string, { files?: Record<string, string>; answer?: string }> = {
  'fix-subtraction': { files: { 'src/math.js': 'function add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n' } },
  'fix-off-by-one': {
    files: { 'lib/range.js': 'exports.range = function range(start, end) {\n  const out = [];\n  for (let i = start; i <= end; i++) out.push(i);\n  return out;\n};\n' },
  },
  'rename-across-files': {
    files: {
      'src/users.js': "function fetchUser(id) {\n  return { id, name: 'User ' + id };\n}\nmodule.exports = { fetchUser };\n",
      'src/orders.js': "const { fetchUser } = require('./users');\nfunction orderOwner(order) {\n  return fetchUser(order.userId).name;\n}\nmodule.exports = { orderOwner };\n",
      'src/report.js': "const users = require('./users');\nexports.title = id => 'Report for ' + users.fetchUser(id).name;\n",
    },
  },
  'add-function': {
    files: {
      'src/strings.js': "function capitalize(s) {\n  return s.charAt(0).toUpperCase() + s.slice(1);\n}\nfunction isPalindrome(text) {\n  const t = text.toLowerCase().replace(/[^a-z0-9]/g, '');\n  return t === [...t].reverse().join('');\n}\nmodule.exports = { capitalize, isPalindrome };\n",
      'test.js': "const assert = require('assert');\nconst { capitalize, isPalindrome } = require('./src/strings');\nassert.strictEqual(capitalize('hello'), 'Hello');\nassert.strictEqual(isPalindrome('Racecar'), true);\nconsole.log('ok');\n",
    },
  },
  'create-config': {
    files: { 'config/app.json': JSON.stringify({ server: { port: 8080, host: '0.0.0.0' }, features: ['search', 'export'] }) },
  },
  'consistent-edit': {
    files: {
      'src/client.js': 'const DEFAULT_TIMEOUT_SECONDS = 45;\n\nfunction request(url, timeout = DEFAULT_TIMEOUT_SECONDS) {\n  return { url, timeout };\n}\n\nmodule.exports = { request, DEFAULT_TIMEOUT_SECONDS };\n',
      'docs/usage.md': '# Usage\n\nRequests time out after 45 seconds by default.\n\n## Options\n\n- `timeout`: seconds to wait (default: 45)\n',
      'README.md': '# Client\n\nA tiny HTTP client. Default timeout: 45 seconds.\n',
    },
  },
  'diagnose-import': { files: { 'app.js': "const { greet } = require('./lib/greeting');\nconsole.log(greet('world'));\n" } },
  'answer-config-port': { answer: 'It listens on port 4101.' },
  'answer-behavior': { answer: 'It returns 0 for negative numbers.' },
  'python-fix': { files: { 'stats.py': 'def mean(values):\n    if not values:\n        return 0\n    return sum(values) / len(values)\n' } },
};

function checkPasses(task: EvalTask, overrides: Record<string, string> = {}): boolean {
  if (!task.check) return true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-verify-'));
  try {
    for (const [rel, content] of Object.entries({ ...task.files, ...overrides })) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const script = path.join(os.tmpdir(), `check-${task.id}-${Date.now()}.cjs`);
    fs.writeFileSync(script, task.check);
    try {
      execFileSync(process.execPath, [script], { cwd: dir, stdio: 'pipe' });
      return true;
    } catch {
      return false;
    } finally {
      fs.rmSync(script, { force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('eval task definitions', () => {
  it('has a solution for every task and unique ids', () => {
    expect(new Set(TASKS.map(t => t.id)).size).toBe(TASKS.length);
    expect(Object.keys(SOLUTIONS).sort()).toEqual(TASKS.map(t => t.id).sort());
  });

  for (const task of TASKS) {
    const runnable = (task.requires ?? []).every(cmd => which(cmd));
    it.skipIf(!runnable)(`${task.id}: fails unsolved, passes with the reference solution`, () => {
      const solution = SOLUTIONS[task.id];
      if (task.check) {
        expect(checkPasses(task)).toBe(false);
        expect(checkPasses(task, solution.files)).toBe(true);
      }
      if (task.answer) {
        expect(checkAnswer(task, 'I am not sure.')).toBeDefined();
        expect(checkAnswer(task, solution.answer!)).toBeUndefined();
      }
    }, 30000);
  }
});

describe('runTask', () => {
  const task = TASKS.find(t => t.id === 'fix-subtraction')!;

  it('runs the agent in a workspace and scores it with the check', async () => {
    const provider = new MockProvider([
      [call('read_file', { path: 'src/math.js' }), done(300, 20)],
      [call('edit_file', { path: 'src/math.js', old_string: 'return a - b;', new_string: 'return a + b;' }), done(400, 20)],
      [text('Fixed the operator.'), done(450, 10)],
    ]);
    const result = await runTask(task, { provider, model: 'mock-model' });
    expect(result).toMatchObject({ id: 'fix-subtraction', status: 'pass', modelCalls: 3, toolCalls: 2, toolErrors: 0 });
    expect(result.promptTokens).toBe(1150);
  });

  it('fails when the check does not pass', async () => {
    const provider = new MockProvider([[text('Looks fine to me.'), done()]]);
    const result = await runTask(task, { provider, model: 'mock-model' });
    expect(result.status).toBe('fail');
    expect(result.reason).toMatch(/AssertionError|Expected/i);
  });

  it('summarizes results as JSON and Markdown', () => {
    const summary = summarize('m', [
      { id: 'a', title: 'A', status: 'pass', durationMs: 1000, modelCalls: 2, toolCalls: 3, toolErrors: 1, promptTokens: 10, completionTokens: 5 },
      { id: 'b', title: 'B', status: 'fail', reason: 'check failed', durationMs: 3000, modelCalls: 1, toolCalls: 1, toolErrors: 0, promptTokens: 5, completionTokens: 5 },
      { id: 'c', title: 'C', status: 'skipped', reason: 'needs python', durationMs: 0, modelCalls: 0, toolCalls: 0, toolErrors: 0, promptTokens: 0, completionTokens: 0 },
    ]);
    expect(summary).toMatchObject({ passed: 1, scored: 2, passRate: 0.5, avgDurationMs: 2000, totalTokens: 25, toolErrorRate: 0.25 });
    expect(summaryMarkdown(summary)).toContain('**1/2 passed (50%)**');
  });
});
