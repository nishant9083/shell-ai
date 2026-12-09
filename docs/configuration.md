# Configuration

Settings come from four places. Later ones win:

1. Built-in defaults.
2. Your config file: `~/.shell-ai/config.json`.
3. Environment variables.
4. Command-line options, which apply to that session only.

Shell AI writes only the settings you change to the config file, never the defaults. That way, improved defaults in new releases reach you automatically. Edits you make to the file while Shell AI is running apply right away. Changes to the server URL or provider need a restart.

You can also view and change settings in the app with `/config` (a picker), or with `/config <key> <value>`, for example `/config contextWindow 32768`.

## Config file reference

`~/.shell-ai/config.json` (all keys optional):

```json
{
  "provider": "ollama",
  "ollamaUrl": "http://localhost:11434",
  "currentModel": "qwen3.5:9b",
  "contextWindow": 32768,
  "maxTokens": 4096,
  "temperature": 0.7,
  "think": true,
  "models": { "fast": "qwen3:4b", "embed": "nomic-embed-text" },
  "permissions": {
    "mode": "auto",
    "allow": ["shell(npm test*)"],
    "deny": ["shell(git push*)"]
  },
  "theme": "dark",
  "repoMap": { "enabled": true, "maxTokens": 1200 },
  "hooks": {
    "PostToolUse": [{ "matcher": "edit_file|write_file", "command": "npx prettier --write \"$SHELL_AI_FILE\"" }]
  }
}
```

| Key | Default | Description |
| --- | --- | --- |
| `provider` | `"ollama"` | `ollama`, or `openai-compat` for LM Studio, llama.cpp, vLLM and other OpenAI-compatible servers |
| `ollamaUrl` | `http://localhost:11434` | Model server URL, for either provider. For OpenAI-compatible servers include the path, usually `/v1`. |
| `apiKey` | — | Key for servers that need one (or `SHELL_AI_API_KEY`) |
| `currentModel` | — | The model to use. Set by `/model`. |
| `contextWindow` | `16384` | Context window in tokens (Ollama `num_ctx`). Capped at the model's own limit. Larger values hold more of a task but use more GPU memory. |
| `maxTokens` | `4096` | Maximum tokens per response |
| `temperature` | `0.7` | Sampling temperature, 0–2 |
| `think` | `true` | Let reasoning models think before answering. `false` is faster. |
| `models.fast` | main model | A smaller model for conversation summaries, subagents and the `auto` mode reviewer |
| `models.embed` | — | Embedding model (e.g. `nomic-embed-text`). Turns on the `semantic_search` tool. |
| `visionModels` | `[]` | Models that can see images, by name or pattern, e.g. `["qwen2.5-vl*", "gemma-3-*"]`. Needed with `openai-compat`, since those servers don't report it. Ollama detects vision itself. |
| `permissions.mode` | `"auto"` | Starting permission mode: `auto`, `manual`, `plan` or `bypass` (the old names `default` and `acceptEdits` mean `manual` and `auto`) |
| `permissions.allow` / `permissions.deny` | `[]` | Permission rules; see [Tools and permissions](tools-and-permissions.md#rules) |
| `theme` | `"dark"` | `dark`, `light`, `high-contrast` or `mono` |
| `repoMap.enabled` | `true` | Include the repository map in the prompt |
| `repoMap.maxTokens` | by model size | Token budget for the map: 500, 1200 or 2500 depending on model size, and never more than 10% of the context window |
| `systemPrompt` | built-in | Replaces the identity part of the built-in system prompt. Tool rules, environment details and instructions are still added. |
| `enabledTools` | all | Tool names the agent may use. Remove a name to disable that tool. |
| `hooks` | — | Commands run on agent events; see [Extending](extending.md#hooks) |

Legacy keys from version 1 (`memory`, `plugins`) are read but have no effect. Old tool names in `enabledTools` are converted automatically.

### Choosing a context window

The context window holds:
- the system prompt and tool definitions (about 5–6k tokens)
- room for the reply (up to `maxTokens`)
- the conversation

With the default 16k, the conversation gets about 6k tokens, which is a few source files. If your GPU has the memory, `/config contextWindow 32768` gives the agent much more room. The status line and `/context` show how full the window is.

## Environment variables

| Variable | Description |
| --- | --- |
| `SHELL_AI_OLLAMA_URL` | Model server URL (same as `--url`) |
| `SHELL_AI_API_KEY` | API key for OpenAI-compatible servers |
| `SHELL_AI_HOME` | Where Shell AI keeps its data (default `~/.shell-ai`) |
| `SHELL_AI_SYSTEM_MD` | `1` to replace the identity prompt with `~/.shell-ai/system.md`, or a path to another file |
| `SHELL_AI_LOG_LEVEL` | `debug`, `info` (default), `warn` or `error` |
| `SHELL_AI_ASCII` | `1` for plain ASCII symbols |
| `SHELL_AI_REDUCED_MOTION` | `1` to turn off animations |
| `NO_COLOR` | Turn off colors |

Shell AI also sets these for the commands the agent runs:
- `SHELL_AI=1`
- `SHELL_AI_TMPDIR`: the session's scratch folder
- the non-interactive settings listed in [Tools and permissions](tools-and-permissions.md#safety-built-into-the-tools)

## Files and folders

**Your user folder (`~/.shell-ai/`):**

| Path | Contents |
| --- | --- |
| `config.json` | Settings |
| `mcp.json` | MCP servers for all projects |
| `AGENTS.md` | Instructions for every project |
| `facts.json` | User-wide memories |
| `commands/`, `agents/`, `skills/` | Your custom commands, subagents and skills |
| `system.md` | Optional system prompt override (with `SHELL_AI_SYSTEM_MD=1`) |
| `logs/` | Log files, one per day, kept for 7 days |
| `projects/<name>-<hash>/` | Per project: `sessions/`, `facts.json`, prompt `history.json`, MCP and hook trust, the semantic index |

**In a project (commit these to share them with your team):**

| Path | Contents |
| --- | --- |
| `AGENTS.md` or `SHELLAI.md` | Project instructions. Files in subfolders apply when you start Shell AI there. |
| `.mcp.json` or `.shell-ai/mcp.json` | Project MCP servers (need `/mcp trust`) |
| `.shell-ai/hooks.json` | Project hooks (need `/hooks trust`) |
| `.shell-ai/commands/`, `.shell-ai/agents/`, `.shell-ai/skills/` | Project commands, subagents and skills |

**Temporary:** each session's scratch folder is `<system temp>/shell-ai/<session id>`.

## Using an OpenAI-compatible server

| Server | `ollamaUrl` |
| --- | --- |
| LM Studio | `http://localhost:1234/v1` |
| llama.cpp `llama-server` | `http://localhost:8080/v1` |
| vLLM | `http://localhost:8000/v1` |

Set `"provider": "openai-compat"` and `currentModel` to the model name the server reports. Tool calling must be enabled on the server, for example `--jinja` for llama.cpp. If a model has no native tool calling, Shell AI falls back to a text-based tool format automatically.
