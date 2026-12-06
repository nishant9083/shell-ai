# @shell-ai/core

The engine behind [Shell AI](https://github.com/nishant9083/shell-ai), with no UI:
- the agent loop
- providers for Ollama and OpenAI-compatible servers
- coding tools, the permission engine, context and memory management, and sessions
- MCP and extensions

Use it to build your own agent front end, or to embed a local coding agent in another tool.

[![NPM Version](https://img.shields.io/npm/v/@shell-ai/core.svg)](https://www.npmjs.com/package/@shell-ai/core)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/nishant9083/shell-ai/blob/main/LICENSE)

## Install

```bash
npm install @shell-ai/core
```

## Example

```typescript
import { Agent, OllamaProvider, PermissionEngine, createCoreTools } from '@shell-ai/core';

const { tools } = createCoreTools({ shells: [] });
const agent = new Agent({
  provider: new OllamaProvider({ baseUrl: 'http://localhost:11434' }),
  model: 'qwen3.5:9b',
  tools,
  permissions: new PermissionEngine({ mode: 'default' }),
  systemPrompt: 'You are a careful coding assistant.',
  contextWindow: 16384,
  maxTokens: 4096,
  // Called for every tool call that needs approval.
  requestApproval: async request => {
    console.log(`Approve? ${request.description}`);
    return { decision: 'allow_once' };
  },
});

for await (const event of agent.run('List the TypeScript files in src and summarize them.')) {
  if (event.type === 'text_delta') process.stdout.write(event.text);
  if (event.type === 'tool_start') console.log(`\n[${event.name}]`);
  if (event.type === 'done') console.log(`\n(${event.reason})`);
}
```

`agent.run()` returns a stream of events:
- `text_delta`, `thinking_delta`, `assistant_message`
- `tool_start`, `tool_output`, `tool_end`, `tool_denied`
- `todos`, `usage`, `compaction`, `status`, `error`, `done`

Conversation history is kept between calls to `run()`.

## Main exports

| Export | Purpose |
| --- | --- |
| `Agent` | The agent loop: streaming, tool execution, approvals, compaction, retries |
| `OllamaProvider`, `OpenAICompatProvider`, `createProvider` | Model servers |
| `createCoreTools`, `defineTool` | The built-in coding tools; define your own |
| `PermissionEngine` | Modes, allow and deny rules, destructive-command block |
| `buildSystemPrompt`, `getEnvironmentInfo` | The system prompt Shell AI uses, with environment details |
| `FactStore`, `SessionStore`, `discoverInstructions` | Memory, sessions, `AGENTS.md` loading |
| `MCPManager`, `loadHooks`, `createTaskTool`, `createSkillTool` | MCP and extensions |
| `ConfigManager`, `logger` | Settings and logging |

See [Architecture](https://github.com/nishant9083/shell-ai/blob/main/docs/architecture.md) for how the pieces fit together.

## License

Apache-2.0 © 2025 Nishant Verma
