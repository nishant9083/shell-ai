# Usage

## The interface

```
❯ fix the failing test in src/math.test.js           ← your message
● Read src/math.js · 12 lines                         ← one line per tool call
● Run npm test · exit 1 · 2.3s
  │ ✗ subtract: expected 1, got 5                     ← last lines of command output
● Edit src/math.js
  │ +1 −1
  │  3 - return a + b;
  │  3 + return a - b;
◆ Fixed `subtract`: it added instead of subtracting.  ← the answer
╭──────────────────────────────────────────────────╮
│ › Ask anything, / for commands, @ to attach a file │
╰──────────────────────────────────────────────────╯
qwen3.5:9b · auto · ctx 34% · 41 tok/s · main
```

- The conversation flows into your terminal's normal scrollback, so you can scroll, select and copy with your terminal's usual tools.
- Only the bottom area (the reply being streamed, running tools, the plan, the prompt and the status line) is redrawn while the agent works.
- The status line shows:
  - the model
  - the permission mode
  - how full the prompt is, out of the context window less the space kept for the reply (yellow at 70%, red at 90%). Older turns are compacted when it reaches 80%.
  - generation speed
  - the git branch

## Typing

| Input | What it does |
| --- | --- |
| Enter | Send. While the agent works, your message is queued and sent after the current turn. |
| Ctrl+J, Alt+Enter, or a trailing `\` | New line |
| ↑ / ↓ | Previous / next prompt (history is kept per project) |
| `@path` | Attach a file or folder; Tab completes paths |
| `/` | Command palette with fuzzy search |
| `!command` | Run a shell command yourself (output is shown to you, not sent to the agent) |
| `# note` | Add a line to the project's `AGENTS.md` |

Editing keys:
- Home / End and Ctrl+A / Ctrl+E jump to the start or end of the line.
- Alt+← / Alt+→ move by word.
- Ctrl+W deletes a word.
- Ctrl+U / Ctrl+K delete to the start or end of the line.
- Ctrl+Y pastes back what you deleted.

Pasted text is inserted as one block, and very long pastes are shown collapsed in the prompt.

## Keys while working

| Keys | Action |
| --- | --- |
| Esc | Interrupt the agent (or close a palette or picker) |
| Ctrl+C | Interrupt, or clear the prompt; press twice to quit |
| Ctrl+D | Quit (on an empty prompt) |
| Shift+Tab | Cycle the permission mode: default → accept edits → plan |
| Ctrl+O | Show full tool output and diffs (in bordered boxes); press again for the compact view |
| Ctrl+T | Show the model's thinking |
| Ctrl+L | Redraw the screen |

## Slash commands

| Command | What it does |
| --- | --- |
| `/help` | Commands and keys |
| `/new` (`/reset`) | Start a new conversation |
| `/clear` | Clear the screen; the conversation continues |
| `/model [name]` | Pick a model (badges show tool support, thinking, vision and context size) |
| `/mode [mode]`, `/plan` | Permission mode; toggle plan mode |
| `/undo` | Restore files to their state before your last message and remove that turn from the conversation |
| `/compact [focus]` | Summarize older turns to free up context |
| `/context` | What is using the context window |
| `/usage` | Tokens, model calls and speed this session |
| `/trace` | Timing of model and tool calls per turn |
| `/memory`, `/memory add <fact>`, `/memory user <fact>`, `/memory forget <id>` | Saved memories (project or user-wide) |
| `/init` | Have the agent write `AGENTS.md` for this project |
| `/sessions`, `/resume [id]` | Saved conversations for this project |
| `/copy` | Copy the last answer to the clipboard |
| `/export [file]` | Save the conversation as Markdown |
| `/tools` | Tools the agent can use |
| `/permissions [allow\|deny\|remove <rule>]` | Permission rules (saved to your config) |
| `/config [key value]` | View or change settings |
| `/theme [name]` | `dark`, `light`, `high-contrast` or `mono` |
| `/jobs` | Background commands started by the agent |
| `/mcp [trust\|reconnect]` | MCP servers, their tools and prompts |
| `/agents [stop <id>]` | Subagent definitions, this session's subagents, and stopping a running one |
| `/commands`, `/skills`, `/hooks [trust\|reload]` | Extensions (see [Extending](extending.md)) |
| `/doctor` | Check the server, model, shells and tools |
| `/info`, `/logs`, `/prompt` | Paths and session; log viewer; the system prompt |
| `/thinking`, `/verbose` | Same as Ctrl+T and Ctrl+O |
| `/exit` (`/quit`) | Quit |

`/model`, `/resume`, `/mode`, `/theme` and `/config` open a picker when you give no argument. Type to filter, then press Enter.

Your own commands from `.shell-ai/commands/` appear in the palette too; see [Extending](extending.md).

## Permission modes

| Mode | Behavior |
| --- | --- |
| `auto` (default) | Reading and edits inside the project run without asking. Any other call that would ask, such as a command, a network request or an edit outside the project, goes to a reviewer model first. It lets routine work through (tests, builds, installs, local git) and asks you about risky calls. |
| `manual` | Reading is free; edits and commands ask first |
| `plan` | Read-only: the agent investigates and proposes a plan, then waits for you |
| `bypass` | Nothing asks. Use only in a throwaway environment. |

In `auto` mode the reviewer runs on `models.fast` when one is set, otherwise on the current model. Tool calls it approved are marked `auto-approved`. When it passes a call to you, the dialog shows its reason. If the reviewer fails or gives no clear answer, you are asked; it never approves on failure. In headless mode, calls it passes on are denied.

Switch with Shift+Tab (`auto` → `manual` → `plan`), `/mode`, or `--mode` on the command line. `/plan` turns plan mode on, and off again back to the mode you were in. The pre-2.0 names still work: `default` means `manual` and `acceptEdits` means `auto`. Destructive commands such as `rm -rf /` are blocked in every mode. See [Tools and permissions](tools-and-permissions.md).

## Undo

Each message you send starts a checkpoint. Every file changed during that turn, by the agent or by a subagent it started, is saved there before its first change. `/undo` returns those files to their state just before your last message and removes that turn from the conversation, so you can rephrase and try again. Run it again to go back one more message.

Changes made by shell commands (for example `git checkout` or a code generator) are not tracked and stay as they are.

## Sessions

Each conversation is saved per project (the git root, or the current folder).

```bash
shell-ai --continue          # continue the most recent session here
shell-ai --resume 3f9c2a1b   # a specific one; /sessions lists them
```

Inside the app, `/resume` opens a picker. A resumed session shows its earlier transcript.

## Context and memory

- **Context window:** long conversations are compacted automatically. Old tool output is cleared first, then older turns are summarized. `/compact` does this on demand, and `/context` shows what is using the space.
- **Images:** with a vision model (the `/model` picker shows a vision badge; on OpenAI-compatible servers, list it in [`visionModels`](configuration.md)), the agent can look at image files: give it the path, for example `what's wrong in ./screenshot.png?`, or drag the file into the terminal. It opens png, jpg, gif and webp files up to 10 MB. Images count toward the context, are removed with old tool output when space runs low, and aren't kept in saved sessions.
- **Instruction files:** `AGENTS.md` (or `SHELLAI.md`) are included in every request. They are read from `~/.shell-ai/`, from the project root, and from folders down to where you started Shell AI.
- **Saved facts:** the agent can remember facts with its memory tools, or you can add them with `/memory add`. Relevant ones are attached to your messages automatically.
- **Repository map:** a short list of the most important files and their definitions is part of the prompt, so the agent knows where things are before it searches.

## Headless mode

Run one prompt without the interface, for scripts and CI:

```bash
sai -p "explain src/index.ts"
git diff | sai -p "write a commit message for this diff"
sai -p "fix the failing test" --mode auto --allowed-tools "shell(npm test*)"
sai -p "summarize the open TODOs" --output-format json
```

| Option | Description |
| --- | --- |
| `-p, --print <prompt>` | The prompt. Piped stdin is added to it. |
| `--output-format text\|json\|stream-json` | Plain text (default). `json` prints one object with `result`, `reason`, `model`, `usage` and `events`. `stream-json` prints one JSON event per line. |
| `--mode <mode>` | Permission mode for the run |
| `--allowed-tools <rules…>` | Tool calls matching these rules are allowed |
| `--max-turns <n>` | Stop after this many model calls |
| `-c`, `-r <id>` | Continue a session |

Nobody is there to answer approval questions, so calls that would ask are denied unless the mode or a rule allows them.

Exit codes:
- `0`: done
- `1`: error
- `2`: step limit reached
- `3`: stopped because the agent was looping
- `130`: cancelled

## Command-line options

| Option | Description |
| --- | --- |
| `-u, --url <url>` | Model server URL for this session (or `SHELL_AI_OLLAMA_URL`) |
| `-m, --model <model>` | Model for this session |
| `-t, --temperature <n>` | Sampling temperature (0–2) |
| `--max-tokens <n>` | Maximum tokens per response |
| `-s, --system <prompt>` | Replace the built-in identity prompt |
| `--append-system-prompt <text>` | Add text to the system prompt for this session |
| `--mode <mode>` | Permission mode |
| `--theme <name>`, `--ascii` | Colors; plain ASCII symbols for limited terminals |
| `-c, --continue`, `-r, --resume <id>` | Continue a session |
| `-p, --print` … | Headless mode (above) |
| `shell-ai mcp …` | Manage MCP servers (see [Extending](extending.md)) |

Options given on the command line apply to that session only; they are never written to your config file.
