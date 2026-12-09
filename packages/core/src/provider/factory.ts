import { minimatch } from 'minimatch';

import { AppConfig } from '../types/index.js';

import { OllamaProvider } from './ollama.js';
import { OpenAICompatProvider } from './openai-compat.js';
import { ModelInfo, Provider } from './types.js';

export interface CreateProviderOptions {
  /**
   * The `visionModels` setting, read on each lookup so edits apply without a restart.
   * Defaults to the value in the config passed to createProvider.
   */
  visionModels?: () => string[] | undefined;
}

/** Build the provider selected in the config. */
export function createProvider(config: AppConfig, options: CreateProviderOptions = {}): Provider {
  const provider: Provider =
    config.provider === 'openai-compat'
      ? new OpenAICompatProvider({
          baseUrl: config.ollamaUrl,
          apiKey: config.apiKey ?? process.env.SHELL_AI_API_KEY,
        })
      : new OllamaProvider({ baseUrl: config.ollamaUrl });
  return withVisionModels(provider, options.visionModels ?? (() => config.visionModels));
}

/** Whether a model name matches one of the `visionModels` entries (names or glob patterns). */
export function isListedVisionModel(model: string, patterns: string[] | undefined): boolean {
  return (patterns ?? []).some(
    pattern => pattern === model || minimatch(model, pattern, { nocase: true })
  );
}

/**
 * Mark the models listed in `visionModels` as able to see images. OpenAI-compatible servers
 * do not report this; Ollama does, and a listed model counts as having vision there too.
 */
export function withVisionModels(
  provider: Provider,
  patterns: () => string[] | undefined
): Provider {
  const mark = (info: ModelInfo): ModelInfo =>
    !info.capabilities.vision && isListedVisionModel(info.name, patterns())
      ? { ...info, capabilities: { ...info.capabilities, vision: true } }
      : info;
  return {
    id: provider.id,
    baseUrl: provider.baseUrl,
    chat: request => provider.chat(request),
    listModels: async () => (await provider.listModels()).map(mark),
    getModelInfo: async model => mark(await provider.getModelInfo(model)),
    checkConnection: () => provider.checkConnection(),
    ...(provider.embed
      ? {
          embed: (model: string, texts: string[], signal?: AbortSignal) =>
            provider.embed!(model, texts, signal),
        }
      : {}),
  };
}
