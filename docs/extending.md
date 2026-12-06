# Extending Shell AI

There are five ways to extend Shell AI:
- **MCP servers** add tools.
- **Custom commands** save prompts you reuse.
- **Hooks** run your own scripts on agent events.
- **Subagents** take on self-contained jobs.
- **Skills** add instructions the agent loads only when needed.

Each can be set up for you (in `~/.shell-ai/`) or for a project (in the repository, shared with your team).

## MCP servers

[Model Context Protocol](https://modelcontextprotocol.io) servers give the agent more tools, such as GitHub, databases, browsers or documentation. Shell AI uses the standard `mcpServers` format, so configurations from other MCP clients work as they are.

### Adding servers

```bash
# A local server (stdio): the command goes after --
shell-ai mcp add github -e GITHUB_TOKEN='${GITHUB_TOKEN}' -- npx -y @modelcontextprotocol/server-github

# A remote server (streamable HTTP; add -t sse for SSE)
shell-ai mcp add docs https://example.com/mcp -H 'Authorization: Bearer ${DOCS_TOKEN}'

# For the current project only, written to .mcp.json
shell-ai mcp add -s project db -- npx -y my-db-mcp

shell-ai mcp list
shell-ai mcp get github
shell-ai mcp remove docs
```

Or edit the file directly: `~/.shell-ai/mcp.json` for you, or `.mcp.json` / `.shell-ai/mcp.json` in a project.

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" }
    },
    "docs": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "excludeTools": ["delete_page"]
    }
  }
}
```

| Field | Description |
| --- | --- |
| `command`, `args`, `env`, `cwd` | A local server started as a process |
| `url`, `headers`, `type` | A remote server. `type` is `http` (default) or `sse`. |
| `includeTools` / `excludeTools` | Only expose, or hide, these tools |
| `timeout` | Request timeout in milliseconds |
| `disabled` | `true` to keep the entry but not connect |

- **Secrets:** `${VAR}` and `${VAR:-default}` are replaced with values from your environment, so tokens don't need to be in the file.
- **Trust:** project servers run commands on your machine, so they connect only after you review them and run `/mcp trust`. If the project changes what a server runs, you are asked again.
- **Tools** appear as `mcp__<server>__<tool>`. They ask for approval unless the server marks them read-only. You can write rules for them, e.g. `/permissions allow mcp__github__search*`.
- **Resources** are available through the `mcp_list_resources` and `mcp_read_resource` tools.
- **Server prompts** become slash commands named `/mcp__<server>__<prompt>`.
- **Status:** `/mcp` shows status and tools, and `/mcp reconnect` reconnects. If a server's tool list changes, the next turn sees the new tools.

## Custom commands

A Markdown file in `.shell-ai/commands/` (project) or `~/.shell-ai/commands/` (user) becomes a slash command named after the file. Subfolders become namespaces: `frontend/component.md` is `/frontend:component`.

```markdown
---
description: Review the staged changes
argument-hint: [focus]
---
Review `git diff --staged`. List bugs and risky changes first, then style issues.
Focus on: $ARGUMENTS
```

- `$ARGUMENTS` is everything typed after the command. `$1` … `$9` are single words.
- `@path` in the file attaches that file, as it does in the prompt.
- Command files only produce a prompt. They never run commands on their own.
- A project command with the same name as a user command takes its place.
- `/commands` lists them.

## Hooks

Hooks run your commands when something happens, for example to format files after every edit, block certain commands, or add context to every message.

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "edit_file|write_file|multi_edit", "command": "npx prettier --write \"$SHELL_AI_FILE\"" }
    ],
    "PreToolUse": [
      { "matcher": "shell", "command": "node scripts/check-command.js", "timeout": 10 }
    ]
  }
}
```

| Event | Runs | Exit code 2 |
| --- | --- | --- |
| `PreToolUse` | Before a tool runs | Blocks the call. Your stderr is the reason given to the agent. |
| `PostToolUse` | After a tool runs | Your stderr is sent to the agent (e.g. lint errors to fix) |
| `UserPromptSubmit` | When you send a message | Blocks the message. Plain stdout is added to it as context. |
| `Stop` | When a turn ends | — |

- **`matcher`** is a regular expression that must match the whole tool name (`edit_file|write_file`, `mcp__github__.*`). Leave it out, or use `*`, to match every tool.
- **`timeout`** is in seconds (default 60).
- **Input:** hooks receive the event as JSON on stdin, and these environment variables:
  - `SHELL_AI_EVENT`
  - `SHELL_AI_TOOL`
  - `SHELL_AI_FILE` (for file tools)
  - `SHELL_AI_PROJECT_DIR`
  - `SHELL_AI_SESSION_ID`
- **Output:** a hook can print `{"decision": "block" | "allow", "reason": "…"}`. `allow` skips the approval question, but never overrides a deny rule or the destructive-command block.
- **Where:**
  - User hooks go under `"hooks"` in `~/.shell-ai/config.json`.
  - Project hooks go in `.shell-ai/hooks.json`, in the same format. They run only after `/hooks trust`, and must be trusted again after every change. `/hooks reload` re-reads them.

## Subagents

The agent can hand a self-contained job to a subagent with the `task` tool, for example "find every place that reads the config". The subagent works in its own empty context, and only its final report comes back. This keeps long investigations from filling a local model's limited context window.

- **Built in:**
  - `explore`: read-only, for searching and reading.
  - `general`: all tools except `task`.
- **Your own:** add `.shell-ai/agents/<name>.md` or `~/.shell-ai/agents/<name>.md`:

  ```markdown
  ---
  name: test-writer
  description: Writes unit tests for a given module
  tools: read_file, grep, glob, write_file, shell
  model: qwen3:8b
  ---
  You write focused unit tests that follow the project's existing test style…
  ```

  `tools` accepts tool names or kinds (`read`, `write`, `exec`, `network`, `meta`) and defaults to all tools. `model` is optional.
- **Approvals:** subagents follow the same permissions and approvals as the main agent, and cannot start further subagents.
- **Fast model:** set `models.fast` in the config to run subagents (and conversation summaries) on a smaller, faster model.
- **Listing:** `/agents` lists them.

## Skills

A skill is a folder of instructions, plus any scripts or reference files, that the agent loads only when a task needs it. Only skill names and descriptions sit in the system prompt, so you can have many without using up context.

```
.shell-ai/skills/release/
  SKILL.md
  checklist.md
  bump-version.js
```

```markdown
---
name: release
description: How to cut a release of this project (versioning, changelog, tags, publishing)
---
1. Run `node .shell-ai/skills/release/bump-version.js <version>`.
2. Follow checklist.md …
```

Put skills in `.shell-ai/skills/` (project) or `~/.shell-ai/skills/` (user). The agent loads one with the `skill` tool. `/skills` lists them.

Shell AI also ships built-in skills:
- `troubleshoot`: how the agent recovers when its own tool calls fail. It covers edit text that does not match, files changed since they were read, shell timeouts and syntax, invalid arguments, denied calls and repeated failures.

A user or project skill with the same name replaces a built-in one.
