import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ConfigManager } from '../config/config.js';
import { PermissionEngine } from '../permissions/engine.js';
import { FileStateTracker } from '../tools/v2/file-state.js';

import { makeTool } from './helpers.js';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-'));
});

afterEach(async () => {
  await fs.remove(dir);
});

describe('FileStateTracker.changedSinceRead', () => {
  it('reports files changed outside the agent once', () => {
    const tracker = new FileStateTracker();
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(a, 'one');
    fs.writeFileSync(b, 'two');
    tracker.record(a);
    tracker.record(b);

    expect(tracker.changedSinceRead()).toEqual([]);
    fs.writeFileSync(a, 'changed by the user');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(a, future, future);
    // Touched but identical content is not a change.
    fs.utimesSync(b, future, future);

    const changed = tracker.changedSinceRead().map(f => path.basename(f).toLowerCase());
    expect(changed).toEqual(['a.txt']);
    expect(tracker.changedSinceRead()).toEqual([]);
    // After the change is reported, the file must be read again before editing.
    expect(tracker.checkWritable(a)).toContain('have not read');
  });
});

describe('ConfigManager live reload', () => {
  it('applies edits made to the file and reports changed keys', () => {
    const file = path.join(dir, 'config.json');
    const manager = new ConfigManager(undefined, undefined, file);
    manager.updateConfig({ temperature: 0.3 });
    expect(manager.reloadFromDisk()).toEqual([]); // our own write is not a change

    fs.writeJsonSync(file, { temperature: 0.9, permissions: { allow: ['shell(npm test*)'] } });
    const changed = manager.reloadFromDisk();
    expect(changed.sort()).toEqual(['permissions', 'temperature']);
    expect(manager.getConfig()).toMatchObject({ temperature: 0.9, permissions: { allow: ['shell(npm test*)'] } });
  });

  it('ignores a half-written or invalid file', () => {
    const file = path.join(dir, 'config.json');
    const manager = new ConfigManager(undefined, undefined, file);
    manager.updateConfig({ temperature: 0.4 });
    fs.writeFileSync(file, '{ "temperature": 0.');
    expect(manager.reloadFromDisk()).toEqual([]);
    expect(manager.getConfig().temperature).toBe(0.4);
  });
});

describe('PermissionEngine.setRules', () => {
  it('replaces configured rules but keeps session approvals', () => {
    const shell = makeTool('shell', 'exec');
    const engine = new PermissionEngine({ allow: ['shell(ls*)'] });
    engine.allowForSession('shell(git status*)');
    engine.setRules({ allow: ['shell(npm test*)'], deny: [] });
    expect(engine.check(shell, { command: 'ls -la' }).behavior).toBe('ask');
    expect(engine.check(shell, { command: 'npm test' }).behavior).toBe('allow');
    expect(engine.check(shell, { command: 'git status' }).behavior).toBe('allow');
  });
});
