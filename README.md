# Shell AI

An agentic coding assistant for your terminal that runs on **local models**. Shell AI reads and edits your code, runs commands, and works through multi-step tasks. It always asks before it changes anything. The model runs on your machine, or on a server you control, through [Ollama](https://ollama.com) or any OpenAI-compatible server. No code leaves your machine.

[![NPM Version](https://img.shields.io/npm/v/@shell-ai/cli.svg)](https://www.npmjs.com/package/@shell-ai/cli)
[![GitHub Stars](https://img.shields.io/github/stars/nishant9083/shell-ai.svg)](https://github.com/nishant9083/shell-ai)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Issues](https://img.shields.io/github/issues/nishant9083/shell-ai.svg)](https://github.com/nishant9083/shell-ai/issues)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/nishant9083/shell-ai/blob/main/CONTRIBUTING.md)

https://github.com/user-attachments/assets/12a96147-797e-48a2-9fa3-3824d5b050fe

## Features

- **Built for local models.**
  - Tool calls from small models are repaired when malformed. Models without native tool support get a text-based tool format.
  - Prompts adapt to the model's size, and a repository map tells the model where things are.
  - Long tasks fit a limited context window: old output is cleared and older turns are summarized automatically.
- **A real coding toolset.**
  - Read, exact-match edit, multi-edit, glob, grep (ripgrep), and directory trees.
  - Shell commands in the shell of the agent's choice (PowerShell, cmd, bash, zsh…), with background jobs.
  - A checklist for multi-step work, web fetch and search, subagents, and optional semantic code search.
- **Safe by default.**
  - Every edit and command needs your approval, with a diff or the exact command shown first.
  - Permission modes and allow/deny rules let you approve less often.
  - Destructive commands are always blocked.
  - `/undo` reverts the last turn's file changes.
  - Edits are refused for files the agent hasn't read or that changed since.
- **A modern terminal UI.**
  - Streaming replies, one line per tool call, and diffs.
  - Full output on demand (Ctrl+O).
  - A multi-line editor with history, command and file palettes.
  - Themes, and a layout that adapts to the terminal's width and height.
- **Remembers what matters.**
  - `AGENTS.md` project instructions and saved facts.
  - Sessions you can continue (`--continue`, `/resume`).
- **Extensible.**
  - MCP servers (standard `mcpServers` format).
  - Custom slash commands, hooks, subagents and skills.
- **Scriptable.** Headless mode (`sai -p "…"`) with JSON output, for scripts and CI.

## Quick start

> **2.0 is in preview.** Until it is released, `npm install -g @shell-ai/cli` installs 1.x. To try 2.0, install `@shell-ai/cli@preview`.

```bash
npm install -g @shell-ai/cli
ollama pull qwen3.5:9b
cd your-project
shell-ai            # or: sai
```

Then ask for what you need, such as "the tests in src/math.test.js fail, find out why and fix it". Press Esc to interrupt, and `/help` lists the commands.

Other ways to run it:

```bash
shell-ai --url http://gpu-box:11434 --model qwen3:8b    # a remote Ollama
shell-ai --continue                                     # pick up the last session
sai -p "explain src/index.ts"                           # one prompt, no UI
git diff | sai -p "write a commit message for this"
```

## Documentation

| Guide | Covers |
| --- | --- |
| [Getting started](docs/getting-started.md) | Requirements, recommended models, first run, remote and OpenAI-compatible servers |
| [Usage](docs/usage.md) | The interface, keys, slash commands, permission modes, undo, sessions, headless mode, all command-line options |
| [Tools and permissions](docs/tools-and-permissions.md) | Every tool, approval, permission rules, project trust |
| [Configuration](docs/configuration.md) | Every setting in `config.json`, environment variables, files and folders |
| [Extending](docs/extending.md) | MCP servers, custom commands, hooks, subagents, skills |
| [Troubleshooting](docs/troubleshooting.md) | Connection problems, model behavior, terminal issues, logs |
| [Architecture](docs/architecture.md) | For contributors: how it works and how to add a tool |
| [Releasing](docs/releasing.md) | For maintainers: release packages with Changesets from `main` |

## Development

```bash
npm install
npm run build
npm test                 # vitest, all packages
npm run lint
npm run dev              # run the CLI from source
```

The repository is an npm workspace with three packages:
- `packages/core`: agent, providers, tools, permissions, context, MCP and extensions.
- `packages/cli`: terminal UI and headless mode.
- `packages/evals`: model benchmark.

To compare models, or to check that a prompt or tool change helps, run the benchmark:

```bash
npm run eval -- --model qwen3.5:9b
npm run eval -- --url http://gpu-box:11434 --model qwen3:8b --tasks fix-subtraction,rename-across-files --repeat 3
```

It reports pass rate, time, model calls, tool errors and tokens per task, and writes the results to `packages/evals/results/`.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [TESTING.md](TESTING.md).

## Credits

Inspired by Google's Gemini CLI, adapted to run on local models. See the [changelog](CHANGELOG.md) for contributors.

## License

Apache-2.0 © 2025 Nishant Verma
