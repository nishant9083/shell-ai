# Tools and permissions

## Tools

| Tool | What it does | Asks first? |
| --- | --- | --- |
| `read_file` | Read a file with line numbers; supports line ranges. Also opens images (png, jpg, gif, webp, up to 10 MB) when the model has vision | No |
| `list_dir` | Directory tree, skipping ignored files | No |
| `glob` | Find files by name pattern | No |
| `grep` | Regex search in files (uses ripgrep when installed) | No |
| `repo_map` | Most important files and their definitions | No |
| `write_file` | Create or replace a file | Yes, except in the session scratch folder |
| `edit_file` | Replace exact text in a file (the text must match once) | Yes |
| `multi_edit` | Several exact replacements in one file, all or nothing | Yes |
| `shell` | Run a command in a shell of the agent's choice, optionally in the background | Yes |
| `shell_output` / `shell_kill` | Read or stop a background command | No |
| `todo_write` | The agent's checklist for multi-step work (shown above the prompt) | No |
| `task` | Hand a self-contained job to a subagent | No (its own tool calls are checked) |
| `skill` | Load a skill's instructions | No |
| `web_fetch` | Fetch a URL as Markdown | Yes |
| `web_search` | Search the web: tries DuckDuckGo, then Bing, then Google, and says why if none answer | Yes |
| `wikipedia_search` | Search Wikipedia, optionally with the article introduction | Yes |
| `memory_add` / `memory_search` / `memory_list` / `memory_delete` | Facts kept across sessions | No |
| `semantic_search` | Find code by meaning (only when an embedding model is configured) | No |
| `mcp__<server>__<tool>` | Tools from MCP servers | Yes, unless the server marks the tool read-only |

`/tools` lists what is enabled in your session. To turn tools off, edit `enabledTools` in the config file.

### Safety built into the tools

- **Read before edit:** the agent must read a file before editing it. If the file changed on disk after it was read (for example, you edited it), the edit is refused until the agent reads it again. You don't have to tell the agent when you change a file: it is told at the start of your next message.
- **Exact edits:** `edit_file` replaces an exact piece of text that must appear exactly once. Line endings and encoding are preserved.
- **Checkpoints:** every changed file is saved before the change. `/undo` reverts the last turn.
- **Non-interactive commands:** every command runs with stdin closed and these variables set: `CI=1`, `TERM=dumb`, `NO_COLOR=1`, `PAGER=cat`, `GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`, `PYTHONUNBUFFERED=1`, `npm_config_yes=true` and `SHELL_AI=1`. This stops commands from hanging on prompts or pagers. Commands have a timeout, and stopping one kills its whole process tree.
- **Shell choice:** Shell AI detects the shells on your machine and tells the agent about them:
  - Windows: PowerShell 7, Windows PowerShell, cmd and Git Bash.
  - macOS and Linux: bash, zsh, sh and fish.

  The agent picks one per command.
- **Scratch folder:** each session gets its own temporary folder, exported to commands as `SHELL_AI_TMPDIR`. The agent puts helper scripts and experiments there, not in your project. Writes there don't need approval. Folders older than 7 days are deleted.
- **Output limits:** long tool output is cut to a size the model can handle, with a note telling the agent how to get the rest.

## Permissions

Every tool call is checked by Shell AI before it runs. The model has no way to approve its own calls. The checks run in this order:

1. **Destructive commands are always blocked,** even in `bypass` mode. Examples: `rm -rf /` or `~`, `Remove-Item -Recurse C:\`, formatting a drive, `mkfs`, writing to a disk device, `shutdown`/`reboot`, `chmod -R 777 /`, fork bombs.
2. **Deny rules** block matching calls.
3. **Plan mode** blocks anything that isn't read-only.
4. **Bypass mode** allows everything else.
5. **Allow rules,** plus anything you allowed "for this session", let matching calls through.
6. **Writes inside the scratch folder** are allowed.
7. **Read-only tools** are allowed.
8. **In `auto` mode,** edits inside the project are allowed, and every other call that would ask goes to a reviewer model first. The reviewer lets routine work through and passes risky calls on to you (see [Permission modes](usage.md#permission-modes)).
9. **Everything else asks you.** When the main agent and a subagent both need an answer, the requests wait in line and the dialog names the subagent that asks.

### Rules

A rule is a tool name, optionally followed by a pattern in parentheses:

| Rule | Matches |
| --- | --- |
| `shell(npm test*)` | Commands starting with `npm test`. `*` matches anything, including spaces, `/` and `\`. |
| `shell(git status)` | Exactly `git status` |
| `edit_file(src/**)` | Edits to files under `src/` (glob pattern; case-insensitive on Windows) |
| `web_fetch(https://docs.python.org/**)` | Fetches from that site |
| `mcp__github__*` | Every tool from the `github` MCP server |
| `web_search` | Every call to the tool |

The pattern is matched against the call's main argument:
- `command` for `shell`
- `path` for file tools
- `url` for `web_fetch`
- `query` for search tools

Add rules in any of these ways:
- In the app:

  ```
  /permissions allow shell(npm run lint*)
  /permissions deny shell(git push*)
  /permissions remove shell(git push*)
  ```

- In the approval dialog, choose "Yes, and don't ask again this session" (session only).
- In `~/.shell-ai/config.json`:

  ```json
  {
    "permissions": {
      "mode": "auto",
      "allow": ["shell(npm test*)", "shell(npm run lint*)"],
      "deny": ["shell(git push*)"]
    }
  }
  ```

- For one run: `--allowed-tools "shell(npm test*)" "edit_file(src/**)"`.

Changes to the config file apply immediately, even in a running session.

### Trust for project files

A repository can include MCP servers (`.mcp.json`) and hooks (`.shell-ai/hooks.json`) that run commands on your machine. Shell AI doesn't start them until you have reviewed them and run `/mcp trust` or `/hooks trust`. If the file changes later, you are asked to trust it again.

## What permissions don't do

Shell AI does not run commands in a sandbox. An approved command runs with your user's rights. Read commands before approving them. In `bypass` mode, only use Shell AI in a disposable environment such as a container or VM.
