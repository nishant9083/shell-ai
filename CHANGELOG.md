# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Releases after 2.0.0 are recorded per package by [Changesets](https://github.com/changesets/changesets):
see [packages/core/CHANGELOG.md](packages/core/CHANGELOG.md) and [packages/cli/CHANGELOG.md](packages/cli/CHANGELOG.md).

## [Unreleased] - 2.0.0

A rewrite of the agent, tools and terminal UI. See the [documentation](docs/README.md) for how to use and configure it.

### Security
- Every tool call is checked by the agent before it runs. In 1.x, parallel tool calls could skip approval, and the model could approve its own calls through an `approved` argument.
- File writes and edits need approval (with a diff). Destructive commands such as `rm -rf /` are always blocked.
- Project-level MCP servers and hooks run only after you trust them.

### Added
- **Agent:** its own agent loop (LangChain/LangGraph removed) with streaming, retries, parallel read-only tools, loop detection and clean cancellation. Repair for broken tool calls from small models (lenient JSON, a text tool protocol for models without native tools, fuzzy tool names, type coercion).
- **Models:** OpenAI-compatible servers (LM Studio, llama.cpp, vLLM) alongside Ollama. Model capability and context-length detection. Separate `models.fast` (summaries, subagents, the `auto` mode reviewer) and `models.embed` (semantic search). `visionModels` marks models that can see images on servers that don't report it.
- **Permissions:** modes `auto` (the default: edits inside the project run, and a reviewer model approves routine commands and asks about risky ones), `manual`, `plan` and `bypass` (Shift+Tab cycles the first three), allow/deny rules, "allow for this session".
- **Tools:**
  - New: `read_file`, `write_file`, `edit_file` (exact match), `multi_edit`, `list_dir`, `glob`, `grep` (ripgrep or built in), `shell` with a choice of shell and background jobs, `todo_write`, `web_fetch`, `repo_map`, `task` (subagents), `skill`, optional `semantic_search`.
  - `read_file` also opens images (png, jpg, gif, webp) for models with vision.
  - Edits are refused for files the agent hasn't read or that changed since.
- **Undo and scratch space:** a checkpoint at the start of every message you send. `/undo` restores files to just before your last message, including changes made by subagents. A per-session scratch folder.
- **Context and memory:**
  - Instruction files (`AGENTS.md`, `SHELLAI.md`); saved facts with search (`/memory`).
  - Automatic conversation compaction (`/compact`, `/context`), and a repository map in the prompt.
  - Saved sessions (`--continue`, `--resume`, `/resume`).
- **Terminal UI:** rebuilt. Streaming replies, tool cards with diffs, an approval dialog, a multi-line editor with history and Home/End, command and file palettes, pickers, a status line with a context gauge, a welcome card showing model, project and mode, a short summary after each turn (time, tool calls, tokens), themes, ASCII mode, and a log viewer.
- **Commands:** `/new`, `/clear`, `/model`, `/mode`, `/plan`, `/undo`, `/compact`, `/context`, `/usage`, `/memory`, `/init`, `/sessions`, `/resume`, `/copy`, `/export`, `/tools`, `/permissions`, `/config`, `/theme`, `/doctor`, `/trace`, `/logs`, `/mcp`, `/commands`, `/agents`, `/skills`, `/hooks`, `/jobs`.
- **Headless mode:** `-p` with `--output-format text|json|stream-json`, `--allowed-tools`, `--mode` and `--max-turns`.
- **Extensibility:**
  - MCP in the standard `mcpServers` format, with resources, prompts and `${VAR}` expansion; `shell-ai mcp add|list|get|remove`.
  - Custom slash commands from Markdown.
  - Hooks (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SubagentStop`).
  - Subagents that run in the foreground or background and can be continued with `message_agent` or stopped with `stop_agent`, and skills, including a built-in `troubleshoot` skill that helps the agent recover when its own tool calls fail.
- **Logging and setup:** structured JSONL logs with secret redaction, live config reload, and first-run model download.
- **Evals:** `packages/evals` with verified benchmark tasks (`npm run eval -- --model <name>`). qwen3.5:9b passes all 9 runnable tasks (the Python task needs Python installed).
- **Documentation:** new guides in `docs/` (getting started, usage, tools and permissions, configuration, extending, troubleshooting, architecture); README, CONTRIBUTING, TESTING and SECURITY rewritten for 2.0.

### Changed
- Node.js 22.12 or newer is required. Node.js 20 reached end-of-life in April 2026 and is no longer supported.
- Tool names use underscores (`shell`, `read_file`, `memory_add`…). Old names in `enabledTools` are migrated automatically; permission rules written with old names need updating.
- Only settings you change are saved to `~/.shell-ai/config.json`. Command-line flags apply to the current session only.
- Ctrl+C interrupts or clears the prompt; press it twice to quit. `/clear` clears the screen, and `/new` starts a new conversation.
- Startup time dropped from about 1 s to about 0.25 s.

### Fixed
- The agent forgot the conversation after about two turns. `/model` had no effect. The context window was 4k. The prompt cursor jumped when typing fast, and the prompt stuck to the top of the screen (#3). Ctrl+Shift+C quit the app (#2).
- Automatic compaction no longer re-runs a summary on every step when it cannot shrink the conversation. Token counts are no longer hidden in logs and `/trace`. The light theme no longer hides text on dark terminals.
- The terminal no longer shakes, and scrollback no longer jumps, while the agent works: the live area at the bottom is kept shorter than the terminal.
- The agent keeps its helper scripts in the session scratch folder instead of your project.
- `wikipedia_search` no longer fails with HTTP 403: it sends the descriptive User-Agent Wikimedia requires, and needs only a query.
- `web_search` returns results again. It sends an honest User-Agent (DuckDuckGo served its bot check to the old fake browser one), tries DuckDuckGo, then Bing, then Google, and returns an error explaining each engine's failure instead of an empty result. Result links point to the real pages instead of search-engine redirects. The `engine` argument was removed.

### Contributors
- **Nishant Verma**: author and maintainer; direction, design decisions and testing of the 2.0 release.
- **Claude** (Anthropic): AI pair programmer for the 2.0 rewrite (agent loop, tools, terminal UI, extensions, tests and documentation), working with the maintainer.

## [1.1.1] - 2025-09-01

### Fixed
- **ES Module Resolution**: Fixed module resolution issues when installing packages globally
  - Resolved `ERR_MODULE_NOT_FOUND` errors for `@langchain/ollama` and other dependencies
  - Improved dependency declaration in CLI package to ensure proper hoisting
  - Enhanced TypeScript module resolution configuration
  - Fixed package exports for better ES module compatibility

### Technical
- Updated CLI package to include all transitive dependencies explicitly
- Improved TypeScript configuration for ES module bundling
- Enhanced package.json exports for better module resolution
- Fixed global installation compatibility issues


## [1.1.0] - 2025-08-30

### Added
- **Model Context Protocol (MCP) Integration**: Full support for connecting to MCP servers
  - HTTP, SSE, and STDIO transport support
  - Multiple authentication methods (Bearer, Basic, API Key, OAuth2)
  - Automatic tool discovery and registration from MCP servers
  - Configurable MCP servers via `~/.shell-ai/mcp.json`
  - Connection management with auto-reconnect capabilities
- **Enhanced Logging System**: Comprehensive logging infrastructure
  - Interactive log viewer with keyboard navigation (`/logs` command)
  - Real-time log filtering by level (info, warn, error, debug)
  - Structured log entries with timestamps and source tracking
  - Log persistence and cleanup mechanisms
- **Improved Terminal UI**: Better user experience with enhanced interface
  - New LogViewer component with React-based terminal UI
  - Keyboard shortcuts for log navigation (arrow keys, page up/down)
  - Log filtering shortcuts (1-5 keys for different levels)
  - Terminal size adaptation for responsive layout

### Enhanced
- **Tool Registry**: Extended to support dynamic MCP tools
- **Agent System**: Improved integration with external MCP tools
- **Configuration**: Enhanced config management for MCP servers
- **Error Handling**: Better error reporting and recovery mechanisms

### Technical
- Added `@modelcontextprotocol/sdk` dependency for MCP support
- Enhanced TypeScript interfaces for MCP configuration and tools
- Improved async handling for external tool connections
- Added comprehensive logging utilities and interfaces

## [1.0.0] - 2025-08-16

### Added
- Initial release of Shell AI
- Interactive command-line interface for local AI models
- Integration with Ollama for local AI inference
- ReAct agent model with reasoning capabilities
- Comprehensive toolset for file operations, shell commands, and web search
- Memory management for conversation persistence
- TypeScript support with full type definitions
- Modular workspace architecture with core and CLI packages
- Zero-network inference for privacy

### Features
- **Core Tools**: File read/write/edit, directory listing, shell execution
- **Search Tools**: Web search, Wikipedia integration, content search
- **Memory Tools**: Add, retrieve, and manage conversation memory
- **Agent Commands**: Help, tools listing, model management
- **Configuration**: Environment variables and config file support

### Technical
- Built with TypeScript 5.x
- ESM modules for modern Node.js
- Commander.js for CLI interface
- Chalk for terminal styling
- Ink for React-based terminal UI components
- ESLint and Prettier for code quality
