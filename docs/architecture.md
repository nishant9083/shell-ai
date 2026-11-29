# Architecture

This page is for contributors. It explains how the pieces fit together and where to make a change.

## Packages

| Package | Contents |
| --- | --- |
| `packages/core` (`@shell-ai/core`) | Everything without a UI: the agent loop, model providers, tools, permissions, context and memory, sessions, MCP and extensions. Usable as a library. |
| `packages/cli` (`@shell-ai/cli`) | The `shell-ai` / `sai` command: the terminal UI (Ink), headless mode, onboarding, `shell-ai mcp` |
| `packages/evals` | Benchmark: runs the real agent on small fixture projects and checks the results (private, not published) |

## How a turn works

```
user input
   │  prepareUserMessage: attach relevant memories, files changed outside the agent
   ▼
Agent.run(input)  ──►  AsyncGenerator<AgentEvent>  ──►  TUI store / headless printer / tests
   │
   ├─ build the request: system prompt (stable prefix) + tools + history, within the token budget
   │     └─ over budget? prune old tool output, then summarize older turns (compaction)
   ├─ provider.chat()  → streamed text, thinking and tool calls (repaired if malformed)
   ├─ for each tool call:
   │     PreToolUse hooks → PermissionEngine.check → ask the user if needed → tool.run
   │     → PostToolUse hooks → result back to the model
   │     (consecutive read-only calls run in parallel)
   └─ repeat until the model answers without tool calls, or a limit or loop is detected
```

- **Events, not callbacks.** `Agent.run()` yields `AgentEvent`s:
  - `turn_start`, `text_delta`, `thinking_delta`, `assistant_message`
  - `tool_start`, `tool_output`, `tool_end`, `tool_denied`
  - `todos`, `usage`, `status`, `compaction`, `error`, `done`

  The terminal UI, headless mode, logs and tests all consume the same stream.
- **Permissions live in the loop.** Tools never decide whether they may run, and the model cannot approve its own calls. The approval UI is the `requestApproval` callback the loop awaits.
- **Typed errors.** `ShellAIError` carries a code, a hint for the user, and whether the call can be retried. Tool failures go back to the model as results; they never escape the loop.

## Core modules (`packages/core/src`)

| Folder | Responsibility |
| --- | --- |
| `agent/` | `loop.ts` (the `Agent` class: turns, steps, compaction, retries, loop breaker), `events.ts`, `approval.ts` (describing a call for the approval dialog) |
| `provider/` | `ollama.ts`, `openai-compat.ts` (streaming, tool calls, thinking, model info, embeddings), `toolcall-repair.ts` (lenient JSON, text tool protocol, fuzzy names, type coercion), `factory.ts` |
| `tools/` | `tool.ts` (the `AgentTool` contract: `name`, `kind`, zod `schema`, `run`), `v2/` (file, search, shell, todo and web-fetch tools; file-state tracking; checkpoints), web search and memory tools |
| `permissions/` | `engine.ts`: modes, allow and deny rules, the destructive-command block, trusted directories |
| `context/` | Token budget, compaction, environment detection (shells, PATH, scratch folder), instruction files, repo map, semantic index |
| `prompts/` | `builder.ts` assembles the system prompt from sections, using one of three profiles (compact, standard, full) chosen by model size |
| `memory/` | `facts.ts`: project and user facts with BM25 search |
| `session/` | Append-only JSONL session files, replay and resume |
| `mcp/` | Config loading (standard format, `${VAR}` expansion, trust) and the connection manager |
| `extensions/` | Custom commands, hooks, subagents (`task` tool), skills |
| `config/` | `ConfigManager`: layered settings, saving only what changed, v1 migration, live reload |
| `store/`, `utils/` | Paths and atomic writes; the logger (JSON lines, redaction) |

## Terminal UI (`packages/cli/src/tui`)

- `keys.ts` parses raw stdin into key events, including bracketed paste and the many Home/End encodings. `editor.ts` is a pure model of the prompt editor.
- `store.ts` is a reducer: agent events and UI actions go in, UI state comes out. `controller.ts` owns input handling, commands, the message queue and approvals.
- `App.tsx` renders finished items with Ink's `<Static>`, so they go into normal terminal scrollback and are printed once. Only the bottom area is redrawn.
- That bottom area must stay shorter than the terminal. Otherwise Ink clears the screen and reprints everything on every frame. `planLiveRegion` in `components.tsx` gives each part an exact number of lines.
- `commands.ts` holds the slash commands. A command returns a `CommandResult`, and the controller applies it.

## Adding a tool

1. Define it with `defineTool` in `packages/core/src/tools/v2/` (or next to the feature it belongs to):
   - Choose the right `kind`: `read` (runs without asking), `write`, `exec`, `network`, or `meta` (internal bookkeeping).
   - Write the description for a small model: when to use the tool, when not to, and its limits.
2. Return `ok(content, display?)` or `fail(message)`. `content` goes to the model; `display` is structured data for the UI.
3. Register it in `createCoreTools` and add its name to `DEFAULT_TOOLS` in `config/config.ts`.
4. Teach the UI to summarize it: `summarizeTool` in `cli/src/tui/format.ts`.
5. Add tests in `packages/core/src/__tests__/` (tools run against a temporary folder).

## Testing

- `npm test` runs the vitest suites of all packages.
- The agent loop is tested with `MockProvider`, which plays back scripted model responses, so no model server is needed.
- Tools are tested against temporary folders; the MCP tests start a real stdio server.
- UI components are rendered with `ink-testing-library` at several widths and heights.
- `npm run eval -- --model <name>` measures real models on the benchmark tasks. Run it before and after changes to prompts or tools. See [TESTING.md](../TESTING.md).
