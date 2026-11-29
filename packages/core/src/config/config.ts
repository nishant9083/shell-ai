import * as path from 'path';
import * as os from 'os';

import fs from 'fs-extra';
import chalk from 'chalk';
import lodash from 'lodash';

import { AppConfig } from '../types/index.js';
import { OllamaClient } from '../client/ollama-client.js';
import { getCoreSystemPrompt } from '../prompts/prompts.js';
import { logger } from '../utils/logger.js';

const { isEqual } = lodash;

/** Opening line of the built-in system prompt shipped in v1.x, used to detect stale copies. */
const V1_PROMPT_MARKER = 'You are an interactive CLI assistant for software development tasks.';

function buildDefaults(): AppConfig {
  return {
    ollamaUrl: 'http://localhost:11434',
    currentModel: '',
    maxTokens: 4096,
    contextWindow: 16384,
    temperature: 0.7,
    systemPrompt: getCoreSystemPrompt(),
    workingDirectory: process.cwd(),
    enabledTools: [
      'file-read',
      'file-write',
      'file-edit',
      'file-search',
      'shell-exec',
      'directory-list',
      'current-directory',
      'web-search',
      'wikipedia-search',
      'memory-list',
      'memory-retrieve',
      'memory-add',
      'memory-delete',
      'file-grep',
      'grep-replace',
      'search-file-content',
    ],
    plugins: [],
    memory: {
      maxMessages: 100,
      persistToFile: true,
      filePath: path.join(os.homedir(), '.shell-ai', 'memory.json'),
    },
  };
}

export interface UpdateOptions {
  /** Write the change to the config file (default true). False keeps it for this session only. */
  persist?: boolean;
}

/**
 * Remove values that should never live in the user's config file: runtime-only fields,
 * values equal to the defaults, and copies of the built-in system prompt saved by v1.x.
 * Keeping the file minimal lets defaults and prompts improve across releases.
 */
export function stripDefaults(
  userConfig: Partial<AppConfig>,
  defaults: AppConfig
): Partial<AppConfig> {
  const result: Partial<AppConfig> = { ...userConfig };
  delete result.workingDirectory;
  if (typeof result.systemPrompt === 'string' && result.systemPrompt.startsWith(V1_PROMPT_MARKER)) {
    delete result.systemPrompt;
  }
  for (const key of Object.keys(result) as (keyof AppConfig)[]) {
    if (result[key] === undefined || isEqual(result[key], defaults[key])) {
      delete result[key];
    }
  }
  return result;
}

/**
 * Layered configuration: defaults < user config file < session overrides (CLI flags).
 * Only values the user explicitly changed are written to disk.
 */
export class ConfigManager {
  private defaults: AppConfig;
  private userConfig: Partial<AppConfig>;
  private sessionOverrides: Partial<AppConfig> = {};
  private config: AppConfig;
  private configPath: string;
  private client: OllamaClient;

  constructor(ollamaUrl?: string, currentModel?: string, configPath?: string) {
    this.configPath = configPath || this.getDefaultConfigPath();
    this.defaults = buildDefaults();
    this.userConfig = this.loadUserConfig();
    if (ollamaUrl) this.sessionOverrides.ollamaUrl = ollamaUrl;
    if (currentModel) this.sessionOverrides.currentModel = currentModel;
    this.config = this.compose();
    this.client = new OllamaClient(this.config);
  }

  async initialize(): Promise<boolean> {
    try {
      const availableModels = await this.client.listModels();
      if (availableModels.length === 0) {
        logger.warn('No models available. Pull one with `ollama pull <model-name>`', 'config');
        console.error(
          chalk.yellow(
            '⚠️ No models available. Please pull a model using `ollama pull <model-name>`'
          )
        );
        return false;
      }

      const isValidModel = availableModels.some(model => model.name === this.config.currentModel);
      if (!isValidModel) {
        if (this.config.currentModel) {
          logger.warn(
            `Model "${this.config.currentModel}" is not installed; using ${availableModels[0].name}`,
            'config'
          );
        }
        // Session-only: an automatic fallback should not overwrite the user's choice.
        this.updateConfig({ currentModel: availableModels[0].name }, { persist: false });
      }
      return true;
    } catch (error) {
      logger.error('Cannot connect to Ollama server', 'config', error);
      console.error(chalk.red('❌ Cannot connect to Ollama server'));
      console.error(chalk.yellow('Make sure Ollama is running at:'), this.config.ollamaUrl);
      console.error(
        chalk.green('To change the url use --url <ollama url> or see help with --help')
      );
      console.error(chalk.gray('Visit https://ollama.ai for installation instructions'));
      return false;
    }
  }

  private getDefaultConfigPath(): string {
    return path.join(os.homedir(), '.shell-ai', 'config.json');
  }

  private compose(): AppConfig {
    return {
      ...this.defaults,
      ...this.userConfig,
      ...this.sessionOverrides,
      workingDirectory: process.cwd(),
    };
  }

  private loadUserConfig(): Partial<AppConfig> {
    try {
      if (fs.existsSync(this.configPath)) {
        const raw = fs.readJsonSync(this.configPath) as Partial<AppConfig>;
        const cleaned = stripDefaults(raw, this.defaults);
        // Migrate files written by v1.x, which stored every default value.
        if (!isEqual(raw, cleaned)) {
          this.writeUserConfig(cleaned);
          logger.info(`Migrated ${this.configPath} to store only changed settings`, 'config');
        }
        return cleaned;
      }
    } catch (error) {
      logger.warn(`Failed to load config from ${this.configPath}`, 'config', error);
    }
    return {};
  }

  /** Atomic write: a crash mid-write never leaves a truncated config file. */
  private writeUserConfig(userConfig: Partial<AppConfig>): void {
    try {
      fs.ensureDirSync(path.dirname(this.configPath));
      const tmpPath = `${this.configPath}.${process.pid}.tmp`;
      fs.writeJsonSync(tmpPath, userConfig, { spaces: 2 });
      fs.renameSync(tmpPath, this.configPath);
    } catch (error) {
      logger.error(`Failed to save config to ${this.configPath}`, 'config', error);
    }
  }

  getConfig(): AppConfig {
    return { ...this.config };
  }

  updateConfig(updates: Partial<AppConfig>, options: UpdateOptions = {}): void {
    if (options.persist === false) {
      this.sessionOverrides = { ...this.sessionOverrides, ...updates };
    } else {
      this.userConfig = stripDefaults({ ...this.userConfig, ...updates }, this.defaults);
      // An explicit change supersedes any session override of the same keys.
      for (const key of Object.keys(updates) as (keyof AppConfig)[]) {
        delete this.sessionOverrides[key];
      }
      this.writeUserConfig(this.userConfig);
    }
    this.config = this.compose();
  }

  resetConfig(): void {
    this.userConfig = {};
    this.sessionOverrides = {};
    this.writeUserConfig(this.userConfig);
    this.config = this.compose();
  }

  getConfigPath(): string {
    return this.configPath;
  }

  validateConfig(): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (!this.config.ollamaUrl || typeof this.config.ollamaUrl !== 'string') {
      errors.push('ollamaUrl must be a valid URL string');
    }

    if (!this.config.currentModel || typeof this.config.currentModel !== 'string') {
      errors.push('currentModel must be a non-empty string');
    }

    if (typeof this.config.maxTokens !== 'number' || this.config.maxTokens <= 0) {
      errors.push('maxTokens must be a positive number');
    }

    if (typeof this.config.contextWindow !== 'number' || this.config.contextWindow < 2048) {
      errors.push('contextWindow must be a number of at least 2048');
    }

    if (
      typeof this.config.temperature !== 'number' ||
      this.config.temperature < 0 ||
      this.config.temperature > 2
    ) {
      errors.push('temperature must be a number between 0 and 2');
    }

    if (!Array.isArray(this.config.enabledTools)) {
      errors.push('enabledTools must be an array');
    }

    if (!Array.isArray(this.config.plugins)) {
      errors.push('plugins must be an array');
    }

    if (!this.config.memory || typeof this.config.memory !== 'object') {
      errors.push('memory configuration is required');
    } else {
      if (
        typeof this.config.memory.maxMessages !== 'number' ||
        this.config.memory.maxMessages <= 0
      ) {
        errors.push('memory.maxMessages must be a positive number');
      }
      if (typeof this.config.memory.persistToFile !== 'boolean') {
        errors.push('memory.persistToFile must be a boolean');
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  exportConfig(): string {
    return JSON.stringify(this.config, null, 2);
  }

  importConfig(configJson: string): void {
    try {
      const imported = JSON.parse(configJson) as Partial<AppConfig>;
      this.userConfig = stripDefaults(imported, this.defaults);
      this.writeUserConfig(this.userConfig);
      this.config = this.compose();
    } catch (error) {
      throw new Error(
        `Failed to import config: ${error instanceof Error ? error.message : 'Invalid JSON'}`
      );
    }
  }
}
