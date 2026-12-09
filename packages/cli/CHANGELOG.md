# @shell-ai/cli

## 2.0.0-preview.1

### Patch Changes

- c63186a: Changes from testing the first 2.0 preview.
  - **Permission modes renamed:** `default` is now `manual`, and `acceptEdits` is now `auto`, which is the new default. In `auto` mode, edits inside the project run without asking, and a reviewer model (`models.fast`) approves routine commands and asks you about risky ones. `bypass` is unchanged and is left out of the Shift+Tab cycle. The old names still work in configs and `--mode`.
  - **Subagents:** they can run in the background, and the agent can continue one with `message_agent` (to answer its question or give a follow-up) or stop it with `stop_agent`. One runs at a time. Subagents run your `PreToolUse` and `PostToolUse` hooks, and a `SubagentStop` hook runs after each one. `/agents` lists the running subagents. `/usage` and `/trace` include their model calls. Subagents no longer refuse large tasks without trying.
  - **`/undo`:** a checkpoint is taken at the start of every message you send. `/undo` restores files to the state just before your last message, including changes made by subagents.
  - **Images:** `read_file` opens png, jpg, gif and webp files for models with vision. With OpenAI-compatible servers, list those models in the new `visionModels` setting.
  - **Context:** the status-line gauge now measures what automatic compaction measures. Summarizing starts at 80% on the gauge, and the gauge updates before each model call. When the server reports that the prompt is too long, the agent shrinks it and tries once more.
  - **Stops:** proposing a call that was denied 3 times ends the turn with its own message, instead of being counted as a failing call.
  - **Tables:** Markdown tables wrap to fit the terminal width, `<br>` in a cell starts a new line, and long words are broken instead of cut off. On narrow terminals, each row is shown as a block of "Header: value" lines.

- Updated dependencies [c63186a]
  - @shell-ai/core@2.0.0-preview.1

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
