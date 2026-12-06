# @shell-ai/cli

## 2.0.0-preview.0

### Major Changes

- 1562e3b: Shell AI 2.0: a rewrite of the agent, tools and terminal UI.
  - Its own agent loop (LangChain/LangGraph removed), with streaming, retries, parallel read-only tools and repair for broken tool calls from small models.
  - Support for OpenAI-compatible servers (LM Studio, llama.cpp, vLLM) alongside Ollama.
  - Every tool call is checked before it runs, with permission modes (`default`, `acceptEdits`, `plan`, `bypass`) and allow/deny rules.
  - New file, search, shell, web and subagent tools, with checkpoints and `/undo`.
  - A rebuilt terminal UI, headless mode (`-p`), MCP servers, custom commands, hooks, subagents and skills.

  Breaking:
  - Node.js 22.12 or newer is required (Node.js 20 is end-of-life).
  - Tool names now use underscores (`shell`, `read_file`, …), and permission rules written with the old names need updating.

  See the [full 2.0.0 release notes](https://github.com/nishant9083/shell-ai/blob/main/CHANGELOG.md) for every change.

### Patch Changes

- Updated dependencies [1562e3b]
  - @shell-ai/core@2.0.0-preview.0
