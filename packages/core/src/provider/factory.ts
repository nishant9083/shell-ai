import { AppConfig } from '../types/index.js';

import { OllamaProvider } from './ollama.js';
import { OpenAICompatProvider } from './openai-compat.js';
import { Provider } from './types.js';

/** Build the provider selected in the config. */
export function createProvider(config: AppConfig): Provider {
  if (config.provider === 'openai-compat') {
    return new OpenAICompatProvider({
      baseUrl: config.ollamaUrl,
      apiKey: config.apiKey ?? process.env.SHELL_AI_API_KEY,
    });
  }
  return new OllamaProvider({ baseUrl: config.ollamaUrl });
}
