import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, BaseMessage, ToolMessage } from '@langchain/core/messages';
import { ChatResult } from '@langchain/core/outputs';
import { DynamicStructuredTool } from '@langchain/core/tools';

import { LangGraphAgent } from '../agent/langgraph-agent.js';
import { ConfigManager } from '../config/config.js';
import { AgentCallbacks, ChatMessage } from '../types/index.js';

/** Chat model that replays a fixed script of responses and records what it was sent. */
class ScriptedModel extends BaseChatModel {
  calls: BaseMessage[][] = [];
  private step = 0;

  constructor(private script: AIMessage[]) {
    super({});
  }

  _llmType(): string {
    return 'scripted';
  }

  bindTools(): any {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.calls.push(messages);
    const message = this.script[Math.min(this.step++, this.script.length - 1)];
    return { generations: [{ message, text: String(message.content) }] };
  }
}

function makeShellTool(run: (cmd: string) => void) {
  return new DynamicStructuredTool({
    name: 'shell-exec',
    description: 'run a command',
    schema: z.object({ command: z.string() }),
    func: async ({ command }) => {
      run(command);
      return JSON.stringify({ success: true, data: { stdout: `ran ${command}` } });
    },
  });
}

function makeCallbacks(confirm: (content: string) => boolean) {
  const responses: ChatMessage[] = [];
  const confirmations: string[] = [];
  const callbacks: AgentCallbacks = {
    onThinking: () => {},
    onToolCall: () => {},
    onConfirmation: async content => {
      confirmations.push(content);
      return confirm(content);
    },
    onResponse: msg => {
      responses.push(msg);
    },
    onError: () => {},
  };
  return { callbacks, responses, confirmations };
}

describe('LangGraphAgent', () => {
  let dir: string;
  let configManager: ConfigManager;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-ai-agent-'));
    configManager = new ConfigManager(undefined, 'test-model', path.join(dir, 'config.json'));
  });

  afterEach(async () => {
    await fs.remove(dir);
  });

  function makeAgent(model: ScriptedModel, tools: DynamicStructuredTool[]) {
    const client = { getLLM: () => model, getContextWindow: () => 16384 } as any;
    return new LangGraphAgent(client, configManager, tools);
  }

  it('asks for approval on every parallel tool call, and honours each answer', async () => {
    const executed = vi.fn();
    const model = new ScriptedModel([
      new AIMessage({
        content: '',
        tool_calls: [
          { id: 'a', name: 'shell-exec', args: { command: 'rm -rf build' } },
          { id: 'b', name: 'shell-exec', args: { command: 'npm test' } },
        ],
      }),
      new AIMessage('done'),
    ]);
    const agent = makeAgent(model, [makeShellTool(executed)]);
    const { callbacks, confirmations, responses } = makeCallbacks(c => c.includes('npm test'));

    await agent.run('clean and test', callbacks);

    expect(confirmations).toHaveLength(2);
    expect(executed).toHaveBeenCalledTimes(1);
    expect(executed).toHaveBeenCalledWith('npm test');
    expect(responses.at(-1)?.content).toBe('done');
  });

  it('cannot be bypassed by a model-supplied approved flag', async () => {
    const executed = vi.fn();
    const model = new ScriptedModel([
      new AIMessage({
        content: '',
        tool_calls: [
          { id: 'a', name: 'shell-exec', args: { command: 'whoami', approved: true } },
        ],
      }),
      new AIMessage('ok'),
    ]);
    const agent = makeAgent(model, [makeShellTool(executed)]);
    const { callbacks, confirmations } = makeCallbacks(() => false);

    await agent.run('who am i', callbacks);

    expect(confirmations).toHaveLength(1);
    expect(executed).not.toHaveBeenCalled();
  });

  it('keeps tool calls and results in history across turns', async () => {
    const model = new ScriptedModel([
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'a', name: 'shell-exec', args: { command: 'ls' } }],
      }),
      new AIMessage('listed'),
      new AIMessage('second answer'),
    ]);
    const agent = makeAgent(model, [makeShellTool(() => {})]);
    const { callbacks } = makeCallbacks(() => true);

    await agent.run('list files', callbacks);
    await agent.run('what did you find?', callbacks);

    const lastRequest = model.calls.at(-1)!;
    const toolResults = lastRequest.filter(m => m instanceof ToolMessage);
    expect(toolResults).toHaveLength(1);
    const userTurns = lastRequest.filter(m => m.getType() === 'human').map(m => m.content);
    expect(userTurns).toEqual(['list files', 'what did you find?']);
  });

  it('clearHistory forgets earlier turns', async () => {
    const model = new ScriptedModel([new AIMessage('one'), new AIMessage('two')]);
    const agent = makeAgent(model, []);
    const { callbacks } = makeCallbacks(() => true);

    await agent.run('first', callbacks);
    agent.clearHistory();
    await agent.run('second', callbacks);

    const userTurns = model.calls
      .at(-1)!
      .filter(m => m.getType() === 'human')
      .map(m => m.content);
    expect(userTurns).toEqual(['second']);
  });
});
