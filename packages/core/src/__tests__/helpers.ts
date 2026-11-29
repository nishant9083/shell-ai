import { z } from 'zod';
import { DynamicStructuredTool } from '@langchain/core/tools';

import { Agent, AgentOptions } from '../agent/loop.js';
import { AgentEvent, ApprovalRequest, ApprovalResponse } from '../agent/events.js';
import { PermissionEngine } from '../permissions/engine.js';
import {
  ChatRequest,
  ModelCapabilities,
  ModelInfo,
  Provider,
  StreamChunk,
  ToolCallRequest,
} from '../provider/types.js';
import { AgentTool, ToolKind, fromLangChainTool } from '../tools/tool.js';

export type ScriptStep = StreamChunk[] | Error | ((request: ChatRequest) => StreamChunk[]);

/** Provider that replays scripted responses and records every request. */
export class MockProvider implements Provider {
  readonly id = 'mock';
  readonly baseUrl = 'mock://';
  requests: ChatRequest[] = [];
  private step = 0;

  constructor(
    private script: ScriptStep[],
    private capabilities: ModelCapabilities = { tools: true, vision: false, thinking: false },
    private contextLength = 32768
  ) {}

  async *chat(request: ChatRequest): AsyncIterable<StreamChunk> {
    this.requests.push(request);
    const step = this.script[Math.min(this.step++, this.script.length - 1)];
    if (step instanceof Error) throw step;
    const chunks = typeof step === 'function' ? step(request) : step;
    for (const chunk of chunks) {
      if (request.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      yield chunk;
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    return [await this.getModelInfo('mock-model')];
  }

  async getModelInfo(model: string): Promise<ModelInfo> {
    return { name: model, contextLength: this.contextLength, capabilities: this.capabilities };
  }

  async checkConnection(): Promise<boolean> {
    return true;
  }
}

let ids = 0;
export const call = (name: string, args: ToolCallRequest['arguments']): StreamChunk => ({
  type: 'tool_call',
  call: { id: `c${ids++}`, name, arguments: args },
});
export const text = (t: string): StreamChunk => ({ type: 'text', text: t });
export const done = (promptTokens = 100, completionTokens = 10): StreamChunk => ({
  type: 'done',
  usage: { promptTokens, completionTokens },
});

/** A tool backed by a spy; returns v1-style JSON envelopes like the real tools. */
export function makeTool(
  name: string,
  kind: ToolKind,
  run: (input: Record<string, any>) => unknown = () => ({ ok: true }),
  schema: z.ZodObject<any> = z.object({ command: z.string().optional(), path: z.string().optional() })
): AgentTool {
  const lc = new DynamicStructuredTool({
    name,
    description: `${name} tool`,
    schema,
    func: async (input: any) => JSON.stringify({ success: true, data: await run(input) }),
  });
  return fromLangChainTool(lc, kind);
}

export function makeAgent(
  provider: Provider,
  tools: AgentTool[],
  approve: (req: ApprovalRequest) => ApprovalResponse | Promise<ApprovalResponse> = () => ({
    decision: 'allow_once',
  }),
  extra: Partial<AgentOptions> = {}
) {
  const approvals: ApprovalRequest[] = [];
  const agent = new Agent({
    provider,
    model: 'mock-model',
    tools,
    permissions: new PermissionEngine(),
    systemPrompt: 'You are a test agent.',
    contextWindow: 16384,
    maxTokens: 1024,
    requestApproval: async req => {
      approvals.push(req);
      return approve(req);
    },
    ...extra,
  });
  return { agent, approvals };
}

export async function collect(iter: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iter) events.push(event);
  return events;
}
