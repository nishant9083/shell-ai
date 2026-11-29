# Shell AI

A powerful, intelligent shell assistant powered by local AI models through Ollama. Shell AI brings advanced AI capabilities directly to your terminal, enabling natural language interaction with your file system, shell commands, and development workflow.

A powerful, lightweight command-line interface for interacting with local AI models (powered by Ollama). This project is inspired by Google’s Gemini-CLI, adapted to run locally and enhanced with powerful agentic capabilities.

[![NPM Version](https://img.shields.io/npm/v/@shell-ai/cli.svg)](https://www.npmjs.com/package/@shell-ai/cli)
[![GitHub Stars](https://img.shields.io/github/stars/nishant9083/shell-ai.svg)](https://github.com/nishant9083/shell-ai)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Issues](https://img.shields.io/github/issues/nishant9083/shell-ai.svg)](https://github.com/nishant9083/shell-ai/issues)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/nishant9083/shell-ai/blob/main/CONTRIBUTING.md)

## Features
- 🧠 **Intelligent Agent**: Utilizes a ReAct (Reason-Act) agent model, allowing it to reason about your requests and use a set of tools to accomplish complex tasks.
- 🔗 **Model Context Protocol (MCP) Integration**: Connect to external MCP servers to extend functionality with custom tools and services.
- 🎯 **Zero-Network Inference**: Runs entirely on your machine using Ollama, ensuring privacy and offline functionality.
- 🛠️ **Extensive Toolset**: Comes with a rich set of tools for file system operations, shell command execution, web searching, and more.
- 📊 **Enhanced Logging**: Interactive log viewer with real-time filtering and navigation for better debugging and monitoring.
- ⚙️ **TypeScript Support**: Fully typed with TS 5.x for robust development.
- 📦 **Modular Workspace**: Separated `core` and `cli` packages for clean architecture and maintainability.

## Table of Contents
- [Shell AI](#shell-ai)
  - [Features](#features)
  - [Table of Contents](#table-of-contents)
  - [Installation](#installation)
  - [Usage](#usage)
    - [Options](#options)
  - [Interaction Modes](#interaction-modes)
    - [Interactive Chat](#interactive-chat)
    - [Slash Commands](#slash-commands)
  - [Available Tools](#available-tools)
  - [Model Context Protocol (MCP) Integration](#model-context-protocol-mcp-integration)
    - [MCP Configuration](#mcp-configuration)
    - [Supported Transport Types](#supported-transport-types)
    - [Authentication Methods](#authentication-methods)
    - [Available MCP Tools](#available-mcp-tools)
  - [Logging and Debugging](#logging-and-debugging)
    - [Interactive Log Viewer](#interactive-log-viewer)
    - [Log Levels](#log-levels)
  - [Configuration](#configuration)
  - [Development](#development)
    - [Publishing](#publishing)
  - [Contributing](#contributing)
  - [License](#license)

https://github.com/user-attachments/assets/12a96147-797e-48a2-9fa3-3824d5b050fe

## Installation
```bash
npm install -g @shell-ai/cli
```
Or run directly with npx:
```bash
npx @shell-ai/cli
```

Make sure you have [Ollama](https://ollama.ai/) installed and a model pulled:
```bash
ollama pull gpt-oss
```

## Usage
```bash
# Start an interactive chat session
shell-ai

# Use a specific model
shell-ai --model mistral
```

### Options
| Option                     | Description                     |
| -------------------------- | ------------------------------- |
| `-u, --url <url>`          | Ollama server URL for this session (or set `SHELL_AI_OLLAMA_URL`). |
| `-m, --model <model>`      | Specify the Ollama model.       |
| `-t, --temperature <temp>` | Set the model's temperature.    |
| `-s, --system <prompt>`    | Provide a custom system prompt. |
| `--mode <mode>`            | Permission mode: `default`, `acceptEdits`, `plan`, `bypass`. |
| `-c, --continue` / `-r, --resume <id>` | Continue the last session, or a specific one. |
| `-p, --print <prompt>`     | Run one prompt non-interactively (`--output-format text\|json\|stream-json`). |
| `--allowed-tools <rules…>` | Allow matching tool calls without asking, e.g. `"shell(npm test*)"`. |
| `--theme <name>`           | `dark`, `light`, `high-contrast` or `mono` (also honors `NO_COLOR`). |
| `--ascii`                  | Plain ASCII symbols for terminals without Unicode. |
| `-h, --help`               | Show help.                      |

## Interaction Modes

### Interactive Chat
Run `shell-ai` without any arguments to start an interactive session. You can chat with the AI, and it will use its tools to answer questions or perform tasks.

```
$ shell-ai
> What is the current directory?
... agent thinking ...
> The current directory is /home/user/project. It contains 5 files and 2 directories.
> /help
... shows help menu ...
```

### Slash Commands
Type `/` to open the command palette. `/model`, `/resume`, `/mode`, `/theme` and `/config` open a picker when used without arguments.

| Command | What it does |
| --- | --- |
| `/new` | Start a new conversation |
| `/clear` | Clear the screen (the conversation continues) |
| `/model`, `/mode`, `/plan`, `/theme` | Model (with capability badges), permission mode, plan mode, colors |
| `/undo` | Revert the last turn's file changes |
| `/compact`, `/context`, `/usage` | Free up context, see what uses it, tokens and speed this session |
| `/memory`, `/init` | Saved facts; have the agent write AGENTS.md |
| `/sessions`, `/resume` | Saved conversations (resuming shows the earlier transcript) |
| `/copy`, `/export` | Copy the last answer; save the conversation as Markdown |
| `/tools`, `/permissions`, `/config` | Tools, allow/deny rules, settings |
| `/doctor`, `/logs`, `/info`, `/mcp`, `/jobs` | Setup check, log viewer, paths, MCP status, background commands |
| `/help`, `/exit` | Help; quit |

On first run with an empty Ollama, Shell AI offers to download a recommended tool-capable model.

### Keyboard
| Keys | Action |
| --- | --- |
| Enter | Send (while the agent works, your message is queued) |
| Ctrl+J, Alt+Enter, or a trailing `\` | New line |
| ↑ / ↓ | Prompt history |
| Home / End, Ctrl+A / Ctrl+E | Start / end of line |
| Alt+← / Alt+→, Ctrl+W, Ctrl+U / Ctrl+K, Ctrl+Y | Word moves, delete word, delete to start/end, paste back |
| Esc | Interrupt the agent (or close the palette) |
| Ctrl+C | Interrupt or clear the prompt; press twice to quit |
| Shift+Tab | Cycle permission mode (default → accept edits → plan) |
| Ctrl+T / Ctrl+O | Show thinking / full tool output |
| `@path`, `!command`, `# note` | Attach a file, run a command yourself, add a note to AGENTS.md |


## Available Tools
Read-only tools run freely. Tools that change files or run commands ask for approval, unless the permission mode or an allow rule says otherwise.

| Tool | What it does | Approval |
| --- | --- | --- |
| `read_file` | Read a file with line numbers; supports line ranges. | No |
| `write_file` | Create or replace a file. | Yes, except in the session scratch folder |
| `edit_file` | Replace exact text in a file (must match uniquely). | Yes |
| `multi_edit` | Several exact replacements in one file, all or nothing. | Yes |
| `list_dir` | Directory tree, skipping .gitignore-d files. | No |
| `glob` | Find files by name pattern. | No |
| `grep` | Regex search in files (ripgrep when installed). | No |
| `shell` | Run a command in any detected shell (PowerShell, cmd, bash, zsh…), optionally in the background. | Yes |
| `shell_output` / `shell_kill` | Read or stop a background command. | No |
| `todo_write` | The agent's checklist for multi-step tasks. | No |
| `web_fetch` | Fetch a URL as Markdown. | Yes (can be allowed per site) |
| `web_search` / `wikipedia_search` | Search the web or Wikipedia. | Yes |
| `memory_add` / `memory_search` / `memory_list` / `memory_delete` | Durable facts across sessions. | No |

Edits are refused if the agent has not read the file, or the file changed since it was read. Every file change is checkpointed, so `/undo` reverts the last turn. Each session also gets a scratch folder (exported to commands as `SHELL_AI_TMPDIR`), and commands run with non-interactive settings (`CI=1`, `GIT_TERMINAL_PROMPT=0`, `PAGER=cat`, …).

## Model Context Protocol (MCP)

Connect MCP servers to give the agent more tools (GitHub, databases, docs, browsers…). Shell AI uses the standard `mcpServers` format, so configs from other MCP clients work as-is.

```bash
# A local (stdio) server: the command goes after --
shell-ai mcp add github -e GITHUB_TOKEN='${GITHUB_TOKEN}' -- npx -y @modelcontextprotocol/server-github
# A remote server (streamable HTTP; add -t sse for SSE)
shell-ai mcp add docs https://example.com/mcp -H 'Authorization: Bearer ${DOCS_TOKEN}'
shell-ai mcp list
shell-ai mcp remove docs
```

Or edit the files directly:

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" }
    },
    "docs": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
  }
}
```

- **Where:** `~/.shell-ai/mcp.json` (all projects), `.mcp.json` or `.shell-ai/mcp.json` in a project.
- **Secrets:** `${VAR}` and `${VAR:-default}` are read from your environment, so tokens stay out of the file.
- **Trust:** project servers can run commands, so they start only after you review them and run `/mcp trust`.
- **Tools:** each server's tools appear as `mcp__<server>__<tool>`, and permission rules work on them (e.g. `/permissions allow mcp__github__search*`). Tools a server marks read-only run without asking. Use `includeTools` / `excludeTools` per server to limit what's exposed.
- **Resources and prompts:** resources can be read with `mcp_list_resources` / `mcp_read_resource`. Server prompts become slash commands (`/mcp__<server>__<prompt>`).
- **In the UI:** `/mcp` shows status, `/mcp reconnect` reconnects, and the v1 `servers: [...]` format is still read.

## Extending Shell AI

### Custom commands
Put a Markdown file in `.shell-ai/commands/` (project) or `~/.shell-ai/commands/` (user); its name becomes a slash command, and subfolders become namespaces (`fe/component.md` → `/fe:component`).

```markdown
---
description: Review the staged changes
argument-hint: [focus]
---
Review `git diff --staged`. Point out bugs and risky changes first. Focus on: $ARGUMENTS
```

`$ARGUMENTS` is everything typed after the command; `$1`…`$9` are single words; `@path` attaches files. Command files never run shell commands themselves. `/commands` lists them.

### Hooks
Run your own commands on agent events, for example to format files after edits or to block risky commands:

```json
{
  "hooks": {
    "PostToolUse": [{ "matcher": "edit_file|write_file|multi_edit", "command": "npx prettier --write \"$SHELL_AI_FILE\"" }],
    "PreToolUse": [{ "matcher": "shell", "command": "node scripts/check-command.js" }]
  }
}
```

| Event | When | Exit code 2 means |
| --- | --- | --- |
| `PreToolUse` | Before a tool runs | Block it (stderr is the reason given to the agent) |
| `PostToolUse` | After a tool runs | stderr is fed back to the agent (e.g. lint errors) |
| `UserPromptSubmit` | When you send a message | Block it; plain stdout is added as context |
| `Stop` | When a turn ends | — |

- **Input:** hooks get the event as JSON on stdin, plus `SHELL_AI_EVENT`, `SHELL_AI_TOOL`, `SHELL_AI_FILE`, `SHELL_AI_PROJECT_DIR` and `SHELL_AI_SESSION_ID`.
- **JSON output:** a hook can print `{"decision":"block"|"allow","reason":"…"}`. `allow` skips the approval prompt, but never overrides a deny rule.
- **Where:** user hooks go under `"hooks"` in `~/.shell-ai/config.json`. Project hooks go in `.shell-ai/hooks.json` and run only after `/hooks trust`; editing the file requires trusting it again.

### Subagents
The agent can hand a self-contained job to a subagent with the `task` tool. The subagent works in its own context window, and only its report comes back, which keeps long investigations from filling a local model's context.
- **Built in:** `explore` (read-only) and `general`.
- **Your own:** add `.shell-ai/agents/<name>.md` with `name`, `description`, `tools` and an optional `model` in the frontmatter, and the system prompt as the body.
- **Fast model:** set `"models": { "fast": "qwen3:4b" }` to run subagents and conversation summaries on a smaller model.
- **Listing:** `/agents` shows them.

### Skills
A skill is a folder with a `SKILL.md` (frontmatter `name` and `description`, then instructions), plus any scripts or references it needs, in `.shell-ai/skills/` or `~/.shell-ai/skills/`. Only the names and descriptions sit in the system prompt; the agent loads a skill with the `skill` tool when a task needs it. `/skills` lists them.

## Logging and Debugging

Shell AI includes a comprehensive logging system to help you monitor and debug agent operations:

### Interactive Log Viewer

Toggle the log viewer with `Ctrl+L`. The viewer provides:

- **Real-time Log Updates**: See logs as they're generated
- **Level Filtering**: Filter by log level (info, warn, error, debug)
- **Keyboard Navigation**: 
  - Arrow keys: Navigate through logs
  - Page Up/Down: Scroll through multiple pages
  - Number keys (1-5): Quick filter by level
  - 'c': Clear all logs
  - 'q' or Escape: Exit viewer

### Log Levels

- **Info**: General information about operations
- **Warn**: Warning messages that don't stop execution
- **Error**: Error messages for failed operations
- **Debug**: Detailed debugging information

Log entries include timestamps, source information, and structured details for comprehensive debugging.

## Configuration
You can set defaults via a `.shell-ai-config` file in your home directory.

## Development
The repository is a monorepo using npm workspaces.

```bash
# Install dependencies
npm install

# Build all packages
npm run build

# Run tests
npm test

# Development mode
npm run dev
```

Packages: `packages/core` (agent loop, providers, tools, memory, MCP, extensions), `packages/cli` (terminal UI, headless mode, commands) and `packages/evals` (benchmark).

### Evaluating models
`packages/evals` runs the real agent on small fixture repositories and checks the result with scripts the agent cannot see. Tasks cover bug fixes, multi-file renames, adding a feature, creating files, consistent edits, diagnosing a crash, and answering questions from code.

```bash
npm run eval -- --model qwen3:8b
npm run eval -- --url http://gpu-box:11434 --model qwen3.5:9b --tasks fix-subtraction,rename-across-files --repeat 3
```

It reports pass rate, time, model calls, tool calls (and failures) and tokens per task, and writes JSON and Markdown to `packages/evals/results/`. Use it to compare models, or to check that a prompt or tool change actually helps.

### Publishing
```bash
# Build and test before publishing
npm run prepublishOnly

# Publish the CLI package
npm publish --workspace @shell-ai/cli --access public

# Publish the core package
npm publish --workspace @shell-ai/core --access public
```

## Contributing
We welcome issues and pull requests! Please read the `CONTRIBUTING.md` guide for details.

1. Fork the repo.
2. Create a feature branch.
3. Run tests and lint.
4. Open a pull request.

## License
Apache-2.0 © 2025 Shell AI Team