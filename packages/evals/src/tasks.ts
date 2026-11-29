/**
 * Eval tasks. Each is a tiny repository (`files`), a prompt, and a check.
 *
 * `check` is a Node script run with the workspace as its working directory; exit code 0
 * means pass. It is stored outside the workspace so the agent cannot read it.
 * `answer` lists phrases the final answer must contain (for question tasks).
 */

export interface EvalTask {
  id: string;
  title: string;
  tags: string[];
  prompt: string;
  files: Record<string, string>;
  check?: string;
  answer?: (string | RegExp)[];
  /** Commands that must be on PATH, otherwise the task is skipped. */
  requires?: string[];
  timeoutMs?: number;
}

const runTest = (file: string) => `
const { execFileSync } = require('child_process');
try {
  execFileSync(process.execPath, [${JSON.stringify(file)}], { stdio: 'pipe' });
} catch (e) {
  console.error(String(e.stderr || e.message));
  process.exit(1);
}
`;

export const TASKS: EvalTask[] = [
  {
    id: 'fix-subtraction',
    title: 'Fix a wrong operator',
    tags: ['bugfix', 'edit'],
    prompt:
      'The test in test.js fails. Find the bug in the source and fix it, then run the test to confirm.',
    files: {
      'src/math.js': 'function add(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add };\n',
      'test.js':
        "const assert = require('assert');\nconst { add } = require('./src/math');\nassert.strictEqual(add(2, 3), 5);\nassert.strictEqual(add(-1, 1), 0);\nconsole.log('ok');\n",
    },
    check: runTest('test.js'),
  },
  {
    id: 'fix-off-by-one',
    title: 'Fix an off-by-one error',
    tags: ['bugfix', 'edit'],
    prompt:
      'range(1, 5) should return [1, 2, 3, 4, 5] but the tests fail. Fix the implementation (not the tests).',
    files: {
      'lib/range.js':
        'exports.range = function range(start, end) {\n  const out = [];\n  for (let i = start; i < end; i++) out.push(i);\n  return out;\n};\n',
      'test/range.test.js':
        "const assert = require('assert');\nconst { range } = require('../lib/range');\nassert.deepStrictEqual(range(1, 5), [1, 2, 3, 4, 5]);\nassert.deepStrictEqual(range(3, 3), [3]);\nconsole.log('ok');\n",
    },
    check: `${runTest('test/range.test.js')}
const fs = require('fs');
if (!fs.readFileSync('test/range.test.js', 'utf8').includes('[1, 2, 3, 4, 5]')) { console.error('tests were changed'); process.exit(1); }`,
  },
  {
    id: 'rename-across-files',
    title: 'Rename a function everywhere',
    tags: ['refactor', 'multi-file'],
    prompt:
      'Rename the function getUser to fetchUser everywhere in this project (definition and all call sites). Keep everything working.',
    files: {
      'src/users.js':
        "function getUser(id) {\n  return { id, name: 'User ' + id };\n}\nmodule.exports = { getUser };\n",
      'src/orders.js':
        "const { getUser } = require('./users');\nfunction orderOwner(order) {\n  return getUser(order.userId).name;\n}\nmodule.exports = { orderOwner };\n",
      'src/report.js':
        "const users = require('./users');\nexports.title = id => 'Report for ' + users.getUser(id).name;\n",
      'test.js':
        "const assert = require('assert');\nconst { orderOwner } = require('./src/orders');\nconst { title } = require('./src/report');\nassert.strictEqual(orderOwner({ userId: 7 }), 'User 7');\nassert.strictEqual(title(2), 'Report for User 2');\nconsole.log('ok');\n",
    },
    check: `${runTest('test.js')}
const fs = require('fs'); const path = require('path');
for (const f of ['src/users.js', 'src/orders.js', 'src/report.js']) {
  const text = fs.readFileSync(f, 'utf8');
  if (/getUser/.test(text)) { console.error('getUser still in ' + f); process.exit(1); }
}
if (!/function fetchUser/.test(fs.readFileSync('src/users.js', 'utf8'))) { console.error('fetchUser not defined'); process.exit(1); }`,
  },
  {
    id: 'add-function',
    title: 'Add a small feature with a test',
    tags: ['feature', 'edit'],
    prompt:
      'Add an exported function isPalindrome(text) to src/strings.js that ignores case, spaces and punctuation. Add a test for it to test.js and make sure all tests pass.',
    files: {
      'src/strings.js':
        'function capitalize(s) {\n  return s.charAt(0).toUpperCase() + s.slice(1);\n}\n\nmodule.exports = { capitalize };\n',
      'test.js':
        "const assert = require('assert');\nconst { capitalize } = require('./src/strings');\nassert.strictEqual(capitalize('hello'), 'Hello');\nconsole.log('ok');\n",
    },
    check: `${runTest('test.js')}
const { isPalindrome, capitalize } = require(require('path').resolve('src/strings.js'));
const assert = require('assert');
assert.strictEqual(typeof isPalindrome, 'function');
assert.strictEqual(isPalindrome('A man, a plan, a canal: Panama'), true);
assert.strictEqual(isPalindrome('Hello'), false);
assert.strictEqual(capitalize('x'), 'X');
if (!/isPalindrome/.test(require('fs').readFileSync('test.js', 'utf8'))) { console.error('no test added'); process.exit(1); }`,
  },
  {
    id: 'create-config',
    title: 'Create a file with a required structure',
    tags: ['create'],
    prompt:
      'Create config/app.json with a "server" object containing "port": 8080 and "host": "0.0.0.0", and a "features" array containing "search" and "export".',
    files: { 'README.md': '# App\n\nConfiguration lives in config/app.json.\n' },
    check: `
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('config/app.json', 'utf8'));
const assert = require('assert');
assert.deepStrictEqual(cfg.server, { port: 8080, host: '0.0.0.0' });
assert.deepStrictEqual([...cfg.features].sort(), ['export', 'search']);`,
  },
  {
    id: 'consistent-edit',
    title: 'Change a value consistently in code and docs',
    tags: ['edit', 'multi-file'],
    prompt:
      'The default timeout changed from 30 seconds to 45 seconds. Update the code constant and every mention in the docs.',
    files: {
      'src/client.js':
        'const DEFAULT_TIMEOUT_SECONDS = 30;\n\nfunction request(url, timeout = DEFAULT_TIMEOUT_SECONDS) {\n  return { url, timeout };\n}\n\nmodule.exports = { request, DEFAULT_TIMEOUT_SECONDS };\n',
      'docs/usage.md':
        '# Usage\n\nRequests time out after 30 seconds by default.\n\n## Options\n\n- `timeout`: seconds to wait (default: 30)\n',
      'README.md': '# Client\n\nA tiny HTTP client. Default timeout: 30 seconds.\n',
    },
    check: `
const fs = require('fs');
const { DEFAULT_TIMEOUT_SECONDS, request } = require(require('path').resolve('src/client.js'));
if (DEFAULT_TIMEOUT_SECONDS !== 45 || request('x').timeout !== 45) { console.error('code not updated'); process.exit(1); }
for (const f of ['docs/usage.md', 'README.md']) {
  const t = fs.readFileSync(f, 'utf8');
  if (/\\b30\\b/.test(t) || !/\\b45\\b/.test(t)) { console.error(f + ' not updated'); process.exit(1); }
}`,
  },
  {
    id: 'diagnose-import',
    title: 'Diagnose a failing run',
    tags: ['bugfix', 'diagnosis'],
    prompt:
      'Running `node app.js` crashes. Find out why and fix it so that it prints the greeting.',
    files: {
      'app.js': "const { greet } = require('./lib/greetings');\nconsole.log(greet('world'));\n",
      'lib/greeting.js': "exports.greet = name => 'Hello, ' + name + '!';\n",
    },
    check: `
const { execFileSync } = require('child_process');
const out = execFileSync(process.execPath, ['app.js'], { encoding: 'utf8' });
if (!out.includes('Hello, world!')) { console.error('wrong output: ' + out); process.exit(1); }`,
  },
  {
    id: 'answer-config-port',
    title: 'Answer a question by reading code',
    tags: ['qa', 'read'],
    prompt:
      'Which port does the server listen on when no PORT environment variable is set? Answer with the number.',
    files: {
      'server.js':
        "const { settings } = require('./config');\nconst port = process.env.PORT || settings.network.port;\nconsole.log('listening on ' + port);\n",
      'config/index.js':
        "const defaults = require('./defaults.json');\nexports.settings = { ...defaults, network: { ...defaults.network, port: defaults.network.port + 1 } };\n",
      'config/defaults.json': '{ "network": { "port": 4100, "host": "localhost" } }\n',
    },
    answer: [/\b4101\b/],
  },
  {
    id: 'answer-behavior',
    title: 'Explain behavior for an edge case',
    tags: ['qa', 'read'],
    prompt: 'What does parseAmount return for the input "-5"? Answer briefly.',
    files: {
      'src/amount.js':
        'function parseAmount(text) {\n  const n = Number(text);\n  if (Number.isNaN(n)) return null;\n  if (n < 0) return 0;\n  return Math.round(n * 100) / 100;\n}\nmodule.exports = { parseAmount };\n',
    },
    answer: [/\b0\b/],
  },
  {
    id: 'python-fix',
    title: 'Fix a Python bug',
    tags: ['bugfix', 'python'],
    requires: ['python'],
    prompt:
      'test_stats.py fails. Fix the bug in stats.py (not the test) and run the test to confirm.',
    files: {
      'stats.py':
        'def mean(values):\n    if not values:\n        return 0\n    return sum(values) / (len(values) - 1)\n',
      'test_stats.py':
        'from stats import mean\n\nassert mean([2, 4, 6]) == 4\nassert mean([]) == 0\nprint("ok")\n',
    },
    check: `
const { execFileSync } = require('child_process');
try { execFileSync('python', ['test_stats.py'], { stdio: 'pipe' }); }
catch (e) { console.error(String(e.stderr || e.message)); process.exit(1); }`,
  },
];
