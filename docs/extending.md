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
| `Stop` | When a turn of the main agent ends | — |
| `SubagentStop` | When a subagent replies or is stopped (input: `agent_id`, `reply`, `reason`) | — |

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

The agent can hand a self-contained job to a subagent, for example "find every place that reads the config". The subagent works in its own context, and only its reply comes back. This keeps long investigations from filling a local model's limited context window.

The main agent coordinates, and subagents talk only to it:

- **`task`** starts a subagent. By default the main agent waits for the reply. With `background: true` it keeps working, and the reply arrives later as a notification. If the main agent is idle by then, Shell AI starts a turn to hand it over; your own queued messages go first. In headless mode (`-p`), the run waits for background subagents before it exits.
- **Replies:** a subagent replies with a report, or with a question when it is blocked by a decision that isn't its own. Each reply ends with an activity line (tool calls made, files changed) that the main agent can check the reply against.
- **`message_agent`** continues a subagent by id (such as `general-1`), with its whole history. That's how the main agent answers its question or gives it the next piece of work. A message to a subagent that is still running reaches it before its next step.
- **`stop_agent`** stops a running subagent. You can stop one with `/agents stop <id>`; the main agent is then told.
- **One at a time:** only one subagent runs at once, alongside the main agent. Starting another while one runs is refused with a note to wait, message it or stop it.

- **Built in:**
  - `explore`: read-only, for searching and reading.
  - `general`: all tools except the main agent's own (`task`, `message_agent`, `stop_agent`, `todo_write`).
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
- **Approvals:** subagents follow the same permission mode, rules and approvals as the main agent. Their approval dialogs name the subagent. They cannot start or message other agents.
- **Hooks:** your `PreToolUse` and `PostToolUse` hooks run for subagent tool calls too, and `SubagentStop` runs when a subagent replies or stops (its JSON input has `agent_id`, `reply` and `reason`).
- **Files:** each subagent keeps its own record of the files it has read. If another agent changes a file after it read it, its edit is refused until it reads the file again.
- **Undo:** a subagent's file changes belong to the turn that is current when it makes them, so `/undo` reverts them together with the main agent's. `/undo` also stops a running background subagent first.
- **Fast model:** set `models.fast` in the config to run subagents (and conversation summaries) on a smaller, faster model.
- **Listing:** `/agents` lists the definitions and this session's subagents, with their status, current activity and tokens. `/usage` and `/trace` include subagent model calls.
- **Lifetime:** subagents live for the session; the 10 most recent finished ones are kept for continuing. They are not restored when you resume a session.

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
