# @shell-ai/cli

The `shell-ai` (and `sai`) command: an agentic coding assistant for your terminal that runs on local models through Ollama or any OpenAI-compatible server.

[![NPM Version](https://img.shields.io/npm/v/@shell-ai/cli.svg)](https://www.npmjs.com/package/@shell-ai/cli)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/nishant9083/shell-ai/blob/main/LICENSE)

## Install

```bash
npm install -g @shell-ai/cli
ollama pull qwen3.5:9b
shell-ai
```

Requires Node.js 22.12 or newer, and a model server: [Ollama](https://ollama.com), LM Studio, llama.cpp or vLLM.

## Usage

```bash
shell-ai                                   # interactive
shell-ai --model qwen3:8b --url http://gpu-box:11434
shell-ai --continue                        # continue the last session in this project
sai -p "explain src/index.ts"              # headless, for scripts and CI
sai -p "fix the failing test" --mode acceptEdits --allowed-tools "shell(npm test*)"
shell-ai mcp add github -e GITHUB_TOKEN='${GITHUB_TOKEN}' -- npx -y @modelcontextprotocol/server-github
```

In the app:
- `/help` lists the commands.
- Shift+Tab changes the permission mode.
- Esc interrupts the agent.
- Ctrl+O shows full tool output.

## Documentation

- [Getting started](https://github.com/nishant9083/shell-ai/blob/main/docs/getting-started.md)
- [Usage](https://github.com/nishant9083/shell-ai/blob/main/docs/usage.md)
- [Tools and permissions](https://github.com/nishant9083/shell-ai/blob/main/docs/tools-and-permissions.md)
- [Configuration](https://github.com/nishant9083/shell-ai/blob/main/docs/configuration.md)
- [Extending](https://github.com/nishant9083/shell-ai/blob/main/docs/extending.md): MCP, custom commands, hooks, subagents, skills
- [Troubleshooting](https://github.com/nishant9083/shell-ai/blob/main/docs/troubleshooting.md)

## License

Apache-2.0 © 2025 Nishant Verma
