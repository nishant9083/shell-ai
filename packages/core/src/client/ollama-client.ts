import { Ollama, Tool as OllamaTool, Message as OllamaMessage, ToolCall } from 'ollama';
import { ChatOllama } from '@langchain/ollama';

import { ChatMessage, AIModel, AppConfig, Tool } from '../types/index.js';

export class OllamaClient {
  private ollama: Ollama;
  private config: AppConfig;
  private llm: ChatOllama;
  /** Context length reported by the model itself, if known. */
  private modelContextLength: number | null = null;

  constructor(config: AppConfig) {
    this.config = config;
    this.ollama = new Ollama({
      host: config.ollamaUrl,
    });
    this.llm = this.buildLLM();
  }

  /**
   * Effective context window: the configured window, capped at what the model supports.
   */
  getContextWindow(): number {
    const configured = this.config.contextWindow || 16384;
    return this.modelContextLength ? Math.min(configured, this.modelContextLength) : configured;
  }

  private buildLLM(): ChatOllama {
    return new ChatOllama({
      model: this.config.currentModel,
      baseUrl: this.config.ollamaUrl,
      temperature: this.config.temperature,
      numCtx: this.getContextWindow(),
      numPredict: this.config.maxTokens,
    });
  }

  /**
   * Read the model's native context length from Ollama (`/api/show`).
   */
  async getModelContextLength(modelName: string): Promise<number | null> {
    try {
      const info = await this.ollama.show({ model: modelName });
      const raw = info.model_info as unknown;
      const entries: [string, unknown][] =
        raw instanceof Map ? Array.from(raw.entries()) : Object.entries(raw ?? {});
      const match = entries.find(([key]) => key.endsWith('.context_length'));
      return match && typeof match[1] === 'number' ? match[1] : null;
    } catch {
      return null;
    }
  }

  /**
   * Switch the active model and rebuild the underlying LLM with its context limits.
   */
  async setModel(modelName: string): Promise<void> {
    this.config = { ...this.config, currentModel: modelName };
    this.modelContextLength = await this.getModelContextLength(modelName);
    this.llm = this.buildLLM();
  }

  async listModels(): Promise<AIModel[]> {
    try {
      const response = await this.ollama.list();
      return response.models.map(model => ({
        name: model.name,
        size: model.size.toString(),
        parameter_size: model.details?.parameter_size || 'unknown',
        quantization_level: model.details?.quantization_level || 'unknown',
        modified_at: new Date(model.modified_at).toISOString(),
        digest: model.digest,
        details: model.details,
      }));
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (_error) {
      throw new Error(`Failed to list models: Check the ${this.config.ollamaUrl} is running`);
    }
  }

  async pullModel(modelName: string): Promise<void> {
    try {
      await this.ollama.pull({ model: modelName });
    } catch (error) {
      throw new Error(
        `Failed to pull model ${modelName}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async deleteModel(modelName: string): Promise<void> {
    try {
      await this.ollama.delete({ model: modelName });
    } catch (error) {
      throw new Error(
        `Failed to delete model ${modelName}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async chatWithTools(
    messages: ChatMessage[],
    tools?: Tool[],
    options?: {
      model?: string;
      temperature?: number;
      maxTokens?: number;
      stream?: boolean;
    }
  ): Promise<{ message: string; toolCalls: ToolCall[] }> {
    try {
      const ollamaMessages: OllamaMessage[] = messages.map(msg => ({
        role: msg.role,
        content: msg.content,
        tool_calls: msg.toolCall
          ? [
              {
                function: {
                  name: msg.toolCall.tool,
                  arguments: msg.toolCall.parameters || {},
                },
              },
            ]
          : undefined,
      }));

      const ollamaTools: OllamaTool[] | undefined = tools?.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));

      const response = await this.ollama.chat({
        model: options?.model || this.config.currentModel,
        messages: ollamaMessages,
        tools: ollamaTools,
        options: {
          temperature: options?.temperature ?? this.config.temperature,
          num_predict: options?.maxTokens ?? this.config.maxTokens,
        },
        stream: false,
      });
      // Remove thinking tags from content if present
      let content = response.message.content;
      if (content && content.includes('<think>') && content.includes('</think>')) {
        content = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      }

      return {
        message: content,
        toolCalls: response.message.tool_calls || [],
      };
    } catch (error) {
      throw new Error(
        `Chat request failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async chat(
    messages: ChatMessage[],
    options?: {
      model?: string;
      temperature?: number;
      maxTokens?: number;
    }
  ): Promise<string> {
    try {
      const response = await this.ollama.chat({
        model: options?.model || this.config.currentModel,
        messages: messages.map(msg => ({
          role: msg.role,
          content: msg.content,
        })),
        options: {
          temperature: options?.temperature ?? this.config.temperature,
          num_predict: options?.maxTokens ?? this.config.maxTokens,
        },
        stream: false,
      });
      return response.message.content;
    } catch (error) {
      throw new Error(
        `Chat request failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async *chatStream(
    messages: ChatMessage[],
    options?: {
      model?: string;
      temperature?: number;
      maxTokens?: number;
    }
  ): AsyncGenerator<string, void, unknown> {
    try {
      const stream = await this.ollama.chat({
        model: options?.model || this.config.currentModel,
        messages: messages.map(msg => ({
          role: msg.role,
          content: msg.content,
        })),
        options: {
          temperature: options?.temperature ?? this.config.temperature,
          num_predict: options?.maxTokens ?? this.config.maxTokens,
        },
        stream: true,
      });

      for await (const chunk of stream) {
        if (chunk.message?.content) {
          yield chunk.message.content;
        }
      }
    } catch (error) {
      throw new Error(
        `Streaming chat request failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async generateEmbedding(text: string, model?: string): Promise<number[]> {
    try {
      const response = await this.ollama.embeddings({
        model: model || 'nomic-embed-text',
        prompt: text,
      });
      return response.embedding;
    } catch (error) {
      throw new Error(
        `Embedding generation failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async isModelAvailable(modelName: string): Promise<boolean> {
    try {
      const models = await this.listModels();
      return models.some(model => model.name === modelName);
    } catch {
      return false;
    }
  }

  async checkConnection(): Promise<boolean> {
    try {
      await this.ollama.list();
      return true;
    } catch {
      return false;
    }
  }

  getConfig(): AppConfig {
    return { ...this.config };
  }

  updateConfig(updates: Partial<AppConfig>): void {
    this.config = { ...this.config, ...updates };
    if (updates.ollamaUrl) {
      this.ollama = new Ollama({ host: updates.ollamaUrl });
    }
    if (updates.currentModel !== undefined) {
      this.modelContextLength = null;
    }
    this.llm = this.buildLLM();
  }
  getLLM(): ChatOllama {
    return this.llm;
  }
}
