import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ConfigManager } from '../config/config.js';

describe('ConfigManager persistence', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-ai-config-'));
    configPath = path.join(dir, 'config.json');
  });

  afterEach(async () => {
    await fs.remove(dir);
  });

  it('does not create a config file just by loading', () => {
    new ConfigManager(undefined, undefined, configPath);
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it('migrates a v1 file down to the values the user changed', () => {
    fs.writeJsonSync(configPath, {
      ollamaUrl: 'http://localhost:11434',
      currentModel: 'qwen3:8b',
      maxTokens: 4096,
      temperature: 0.7,
      systemPrompt: 'You are an interactive CLI assistant for software development tasks. old',
      workingDirectory: '/some/old/dir',
      plugins: [],
    });

    const manager = new ConfigManager(undefined, undefined, configPath);

    expect(fs.readJsonSync(configPath)).toEqual({ currentModel: 'qwen3:8b' });
    expect(manager.getConfig().workingDirectory).toBe(process.cwd());
    expect(manager.getConfig().systemPrompt).not.toContain(' old');
  });

  it('keeps a custom system prompt', () => {
    fs.writeJsonSync(configPath, { systemPrompt: 'Be terse.' });
    const manager = new ConfigManager(undefined, undefined, configPath);
    expect(manager.getConfig().systemPrompt).toBe('Be terse.');
  });

  it('keeps session overrides out of the file', () => {
    const manager = new ConfigManager('http://remote:11434', 'llama3', configPath);
    manager.updateConfig({ temperature: 0.1 }, { persist: false });

    expect(manager.getConfig()).toMatchObject({
      ollamaUrl: 'http://remote:11434',
      currentModel: 'llama3',
      temperature: 0.1,
    });
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it('persists explicit changes, superseding session overrides', () => {
    const manager = new ConfigManager(undefined, 'llama3', configPath);
    manager.updateConfig({ currentModel: 'qwen3:8b' });

    expect(fs.readJsonSync(configPath)).toEqual({ currentModel: 'qwen3:8b' });
    expect(manager.getConfig().currentModel).toBe('qwen3:8b');
  });
});
