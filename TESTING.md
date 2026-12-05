# Testing

Shell AI has two kinds of tests:
- **The test suite** (vitest) checks the code and needs no model server.
- **The benchmark** (`packages/evals`) measures how well real models do real tasks with the agent.

## Running the test suite

```bash
npm test                         # everything
npm run test:core                # packages/core only
npm run test:cli                 # packages/cli only
npm run test:watch               # re-run on change
npm run test:coverage            # with a coverage report
npx vitest run -t "compaction"   # tests whose name matches
```

Tests live in `src/__tests__/` in each package. CI runs them on Linux, macOS and Windows with Node 22, 24 and 26, after the build and `npm run lint:check`.

## What is covered

| Area | Files (`packages/core/src/__tests__/` unless noted) | How |
| --- | --- | --- |
| Agent loop | `loop.test.ts`, `compaction.test.ts`, `approval.test.ts` | `MockProvider` (in `helpers.ts`) plays back scripted model responses: tool calls, text, errors |
| Providers and tool-call repair | `providers.test.ts`, `toolcall-repair.test.ts` | Recorded server responses; malformed JSON and text tool calls |
| Permissions | `permissions.test.ts` | Modes, rules, the destructive-command block |
| Tools | `tools-v2.test.ts` | Real files in a temporary folder; every detected shell |
| Context and memory | `memory-context.test.ts`, `repo-map.test.ts`, `semantic-index.test.ts` | Prompt building, instruction files, facts, repo map, embeddings with a fake provider |
| Config and sync | `config.test.ts`, `sync.test.ts` | Saving only changed settings, migration, live reload, changed-file notices |
| Logging | `tool-and-logger.test.ts` | Redaction, log files |
| MCP and extensions | `mcp-stdio.test.ts`, `extensions.test.ts` | A real stdio MCP server; commands, hooks, subagents, skills |
| Terminal UI | `packages/cli/src/__tests__/tui*.test.tsx` | Key parsing, the editor, the store, controller flows, and components rendered at several widths and heights |
| CLI | `packages/cli/src/__tests__/headless.test.ts`, `cli-integration.test.ts` | Headless output formats and exit codes; the built binary |

## Writing tests

- **The agent:** build an agent with `makeAgent(new MockProvider([...turns]))` and script each model response with `call(...)`, `text(...)` and `done()`. No model server is involved.
- **Files:** create a temporary folder in `beforeEach`, remove it in `afterEach`, and never touch the repository.
- **Components:** render them inside a `UiContext.Provider` with `ink-testing-library`. Check that every line fits the width, at narrow and wide sizes.
- **Bug fixes:** add a test that fails without the fix.

## The benchmark

`packages/evals` runs the real agent, with the real tools, on small fixture projects. Each run gets a fresh temporary copy, and a check script the agent never sees decides pass or fail. Each task's check is verified to fail on the unsolved project and pass with a reference solution.

```bash
npm run eval -- --model qwen3.5:9b
npm run eval -- --url http://gpu-box:11434 --model qwen3:8b --tasks fix-subtraction,rename-across-files --repeat 3
```

It reports pass rate, time, model calls, tool calls and failures, and tokens for each task. Results are written as JSON and Markdown to `packages/evals/results/`, which git ignores.

Tasks cover:
- bug fixes
- multi-file renames
- adding a function
- creating a config file
- consistent edits across files
- diagnosing a crash
- answering questions from code
- a Python fix (skipped when Python isn't installed)

Run the benchmark before and after any change to prompts, tool descriptions or context handling.
