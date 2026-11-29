# Shell AI: instructions for AI coding assistants

Shell AI is an agentic coding CLI that runs on local models (Ollama or OpenAI-compatible servers). It is a TypeScript (ESM) monorepo using npm workspaces.

## Packages

- `packages/core`: UI-free engine.
  - The agent loop: `agent/loop.ts`, which emits `AgentEvent`s.
  - Providers, tools (`tools/v2/`), the permission engine, context and memory, prompts, sessions, MCP, extensions.
- `packages/cli`: the `shell-ai` / `sai` command. The terminal UI is in `src/tui/` (Ink, a reducer store and a controller); headless mode and onboarding are in `src/cli/`.
- `packages/evals`: model benchmark.

See `docs/architecture.md` for the full picture.

## Rules

1. Core code never prints to the terminal; use `logger` from `utils/logger.ts`.
2. Tool permission checks happen only in the agent loop (`PermissionEngine`). Never add approval flags to tool arguments.
3. New tools:
   - Use `defineTool` with a zod schema and the right `kind`: `read`, `write`, `exec`, `network` or `meta`.
   - Return `ok(...)` / `fail(...)`.
   - Register them in `createCoreTools` and `DEFAULT_TOOLS`.
   - Add a summary in `cli/src/tui/format.ts`.
4. Tool descriptions and errors are read by small local models: be explicit and concrete.
5. Write files atomically (`writeFileAtomic`) and use absolute paths. Code must work on Windows, macOS and Linux.
6. UI components read colors and symbols from the theme (`theme.ts`) and must fit any width. The live region must stay shorter than the terminal.
7. Tests use vitest. Put them in `src/__tests__/`, use `MockProvider` for agent behavior and temporary folders for file tests. Never write to the repository in tests.
8. Before finishing: `npm run build`, `npm run lint:check` and `npm test`.
