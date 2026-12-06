# Getting started

Shell AI is a coding agent for your terminal that runs on local models. It reads and edits your code, runs commands, and works through multi-step tasks, asking before it changes anything. The model runs on your own machine (or a server you control) through [Ollama](https://ollama.com) or any OpenAI-compatible server, such as LM Studio, llama.cpp or vLLM.

## Requirements

- Node.js 22.12 or newer.
- A model server:
  - **Ollama** (recommended): install it from [ollama.com](https://ollama.com).
  - **Or an OpenAI-compatible server:** LM Studio, llama.cpp `llama-server`, vLLM, and similar.
- A model that supports tool calling. Good starting points:

  | Model | Size | Notes |
  | --- | --- | --- |
  | `qwen3.5:9b` | ~6.6 GB | Strong all-round choice on a single GPU |
  | `qwen3:8b` | ~5 GB | Good tool use, thinking mode |
  | `qwen3:4b` | ~2.5 GB | For smaller GPUs or laptops; also good as the fast model |
  | `gpt-oss:20b` | ~13 GB | Stronger reasoning if you have the memory |

- Optional: [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) on your PATH makes searches faster. Shell AI falls back to a built-in search without it.

## Install

```bash
npm install -g @shell-ai/cli
```

This installs two equivalent commands: `shell-ai` and the shorter `sai`. To try it without installing, run `npx @shell-ai/cli`.

## First run

```bash
ollama pull qwen3.5:9b   # once
cd your-project
shell-ai
```

If your Ollama server has no models yet, Shell AI offers to download one on first run (`qwen3:8b` by default, or any name you type).

Then just ask, for example:

```
› The tests in src/math.test.js fail. Find out why and fix it.
```

The agent reads files freely, and asks before it edits a file or runs a command. You see a diff or the exact command, and choose:
- **Yes**
- **Yes, and don't ask again this session** for similar calls
- **No**, optionally telling it what to do instead

Press **Esc** at any time to interrupt.

## Using a remote or different server

```bash
# A different Ollama host for this session
shell-ai --url http://gpu-box:11434
# Or for every session in this shell
export SHELL_AI_OLLAMA_URL=http://gpu-box:11434      # PowerShell: $env:SHELL_AI_OLLAMA_URL = "..."
```

For an OpenAI-compatible server (LM Studio, llama.cpp, vLLM), set the provider in `~/.shell-ai/config.json`:

```json
{
  "provider": "openai-compat",
  "ollamaUrl": "http://localhost:1234/v1",
  "currentModel": "qwen2.5-coder-14b-instruct"
}
```

If the server needs a key, set `apiKey` there, or set the `SHELL_AI_API_KEY` environment variable. See [Configuration](configuration.md) for every setting.

## Give the agent project context

Run `/init` in a project and the agent writes an `AGENTS.md` describing how to build, test and work in it. Shell AI loads that file into every session. You can edit it yourself, or add a line from the prompt with `# always run npm run lint before committing`.

## Next steps

- [Usage](usage.md): the interface, commands, keys, sessions and headless mode.
- [Tools and permissions](tools-and-permissions.md): what the agent can do and how approval works.
- [Configuration](configuration.md): settings, environment variables and files.
- [Extending](extending.md): MCP servers, custom commands, hooks, subagents and skills.
- [Troubleshooting](troubleshooting.md)
