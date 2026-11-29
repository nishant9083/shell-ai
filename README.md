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

## Model Context Protocol (MCP) Integration

Shell AI supports the Model Context Protocol (MCP), allowing you to extend functionality by connecting to external MCP servers. This enables integration with databases, APIs, custom tools, and third-party services.

### MCP Configuration

Create a configuration file at `~/.shell-ai/mcp.json` to define your MCP servers:

```json
{
  "servers": [
    {
      "name": "github-server",
      "enabled": true,
      "http": {
        "url": "https://api.github.com/mcp",
        "auth": {
          "type": "bearer",
          "token": "your_github_token"
        }
      },
      "description": "GitHub MCP server integration"
    }
  ],
  "globalTimeout": 30000,
  "maxConcurrentConnections": 10,
  "enableAutoReconnect": true
}
```

### Supported Transport Types

- **HTTP**: Standard HTTP connections with authentication support
- **SSE**: Server-Sent Events for real-time communication
- **STDIO**: Local process communication for development

### Authentication Methods

- **Bearer Token**: For OAuth2 and API tokens
- **Basic Auth**: Username/password authentication
- **API Key**: Custom API key headers
- **OAuth2**: Full OAuth2 flow support

### Available MCP Tools

Once connected, MCP servers automatically expose their tools to the Shell AI agent. Tools are discovered dynamically and integrated into the existing tool registry.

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