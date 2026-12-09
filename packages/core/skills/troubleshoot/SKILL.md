---
name: troubleshoot
description: Recover when your own tool calls fail or the same error keeps coming back (edit text not found, file changed since read, command timed out, permission denied, invalid arguments, unknown tool)
---
Use this when a tool call fails, or when you are about to retry something that already failed.

## Rules

1. Read the whole error. It usually says what to do next.
2. Never send the same failing call again unchanged. After 3 identical failures the turn is stopped ("The agent kept repeating a failing tool call"). The same goes for proposing a denied call again: after 3 the turn stops ("The agent kept proposing a tool call that was denied").
3. Change one thing per retry, based on what the error said.
4. If two different fixes fail, stop. Tell the user what you tried and what the error says, and ask.
5. A denied or blocked call is a decision, not a bug. Do not retry it or work around it.

## File tools

**`old_string was not found in <file>`**
- Your text does not match the file exactly. Usual causes: wrong indentation, tabs vs spaces, a changed line, text copied from the line-numbered view.
- Call `read_file` again, then copy the lines exactly, without the line-number prefix.
- Use a shorter `old_string`: two or three distinctive lines are enough.

**`old_string matches N places`**
- Add surrounding lines until the text is unique, or set `replace_all: true` if every match should change.

**`old_string and new_string are identical`**
- Your edit changes nothing. Check whether the change is already in the file.

**`You have not read <file> yet`** / **`<file> was modified since you last read it`**
- Call `read_file` on that file, then redo the edit against the new content. The user may have changed it, so do not undo their changes.

**`File not found: <path>. Use write_file to create a new file.`**
- To create the file, use `write_file`. Otherwise the path is wrong: find it with `glob` (for example `**/name.ts`).

**`File not found`** / **`Directory not found`** / **`Path not found`**
- Do not guess paths. Use `list_dir` or `glob` to find the real one. Relative paths start from the working directory.

**`is a directory. Use list_dir instead.`** → call `list_dir`.
**`is a binary file`** → do not read it as text. Use a shell tool if you really need its contents.

## Shell

**Exit code is not 0**
- Read stderr in the result. Fix the cause (missing dependency, wrong directory, typo) before running it again.
- `command not found` / `is not recognized`: the program is not installed or not on PATH. Tell the user. Do not install things without asking.

**Wrong shell syntax**
- Check which shell you are in. On Windows the default may be PowerShell: no `&&` in Windows PowerShell 5, `$env:NAME` for variables, `Get-ChildItem` for `ls -la`. Use the `shell` parameter to pick another shell if one is listed.
- `Shell "<name>" is not available. Available: …` → use one of the shells it lists.

**`Timed out after Ns and was stopped`**
- For servers, watchers and long builds, use `run_in_background: true`, then read output with `shell_output` and stop the job with `shell_kill`.
- For a slow command that does finish, raise `timeout_ms` (max 600000).
- Commands get no input, so prompts, editors and pagers fail or hang. Use non-interactive flags such as `--yes`, `-y`, `--no-pager` or `CI=1`.

**`Working directory does not exist`** → fix `workdir`, or leave it out.
**`No background job <id>`** → use an id from the "Known jobs" list it gives.

## Arguments and tools

**`Invalid arguments for <tool>`**
- The issues listed name the field that is wrong. Fix only that field and call again. Check required fields and types: numbers are not strings, lists are arrays.

**`Unknown tool "<name>"`**
- Use only names from the "Available tools" list in the error. Do not invent tools.

**`Only one item can be in_progress at a time.`** (`todo_write`)
- Mark the current item completed before you start the next.

## Permissions

**`The user denied this tool call`**
- Do not retry it. Follow what the user said. If they said nothing, ask what they want instead.

**`Plan mode is read-only`**
- You can only read now. Finish the plan, show it, and wait for approval.

**`Blocked: this command is destructive`** / **`Blocked by a deny rule`** / **`A hook blocked this call`**
- This is the user's policy. Do not rephrase the command to get around it. Find a safer way, or explain why the action is needed and let the user decide.

## Web

**`web_fetch`: HTTP 403/404/429, timeout, or "not a text page"**
- 404: the URL is wrong. Search for the right one instead of guessing.
- 403/429: the site blocks or rate-limits tools. Do not hammer it. Use another source.
- Not a text page: PDFs and images cannot be read with `web_fetch`.

**`web_search` finds nothing, or HTTP 202**
- The search engines are rate limiting. Wait, use fewer and more specific searches, or answer from what you already have and say so.

## Running out of room

**`Stopped after N model calls in one turn`**
- Summarize what is done and what is left, and let the user say "continue".

**Context is filling up** (older turns get summarized)
- Read only the lines you need (offset/limit), search with `grep` instead of reading whole files, and use the `task` tool for wide searches.

## Problems the user must fix

Some problems are not yours to solve. Stop and tell the user, with the fix:
- "Cannot reach the model server": start Ollama with `ollama serve`, or set the right URL with `--url` or `SHELL_AI_OLLAMA_URL`.
- "Model not found": `ollama pull <model>`, or pick another model with `/model`.
- MCP server errors: `/mcp` shows server status, `/mcp reconnect` retries.
- Anything unclear: suggest `/doctor`. It checks the server, model, shells, ripgrep, git and MCP. Logs are in `~/.shell-ai/logs/`, and `/logs` opens them.
