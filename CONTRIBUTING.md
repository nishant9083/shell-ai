# Contributing to Shell AI

Thanks for helping improve Shell AI! This guide covers setting up the project, making a change, and opening a pull request.

## Setup

Requirements:
- Node.js 22.12 or newer, and npm 8 or newer
- Git
- For trying changes against a real model: [Ollama](https://ollama.com) with a tool-capable model, such as `qwen3.5:9b` or `qwen3:8b`. The test suite does not need a model server.

```bash
git clone https://github.com/YOUR_USERNAME/shell-ai.git
cd shell-ai
npm install
npm run build
npm test
npm run dev          # run the CLI from source
```

To point the dev build at another server, set `SHELL_AI_OLLAMA_URL`. In PowerShell: `$env:SHELL_AI_OLLAMA_URL = "http://host:11434"`.

## Project layout

```
packages/
  core/     @shell-ai/core: agent loop, providers, tools, permissions, context, memory, sessions, MCP, extensions
  cli/      @shell-ai/cli: the shell-ai / sai command (terminal UI, headless mode, onboarding)
  evals/    model benchmark (private)
docs/       user and contributor documentation
```

[docs/architecture.md](docs/architecture.md) explains how a turn flows through the agent, and where each kind of change belongs, including how to add a tool.

## Making a change

1. Create a branch: `git checkout -b fix/short-description`.
2. Make the change, and add or update tests next to the code (`src/__tests__/`).
3. Check everything the CI checks:

   ```bash
   npm run build
   npm run lint:check     # ESLint + Prettier, no warnings allowed
   npm test
   ```

   `npm run lint:fix` fixes formatting.
4. If you changed prompts, tool descriptions or context handling, run the benchmark before and after, and include the numbers in your pull request:

   ```bash
   npm run eval -- --model qwen3.5:9b
   ```

5. If users will notice the change, update the docs in `docs/` and add a line to `CHANGELOG.md` under "Unreleased".
6. Commit using [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `perf:` or `chore:`.

## Guidelines

- **Core has no UI.**
  - `packages/core` must not print to the terminal; use `logger`.
  - The UI consumes the agent's events and never reaches into the agent's internals.
- **Permissions stay in the agent loop.** A tool never asks for approval itself, and no tool argument can approve a call.
- **Write for small models.** Tool descriptions and error messages are read by 7–14B models. Be explicit about when to use a tool and what to do when it fails.
- **Cross-platform.**
  - Use absolute paths.
  - Handle CRLF.
  - Test shell-related changes on Windows as well as macOS or Linux (CI runs all three).
- **Keep the terminal UI responsive.** Check new components at narrow and wide widths and short heights. The bottom live area must stay shorter than the terminal (see `planLiveRegion`).

## Pull requests

In the description, say what the change does, why it's needed, and how you tested it. Link the issue it fixes (`Fixes #123`). CI must pass on Linux, macOS and Windows with Node 22, 24 and 26.

If your change affects a published package (`@shell-ai/core` or `@shell-ai/cli`), add a Changeset:

```bash
npx changeset
```

Pick the package, the bump type (`patch` for fixes, `minor` for new features, `major` for breaking changes) and write a one-line summary for the changelog. Commit the generated `.changeset/*.md` file with your change. Docs-only, test-only and internal changes don't need one. See [Releasing](docs/releasing.md) for what happens next.

A pre-commit hook runs ESLint and Prettier on the files you stage.

## Reporting bugs

[Open an issue](https://github.com/nishant9083/shell-ai/issues) with:
- what you did and what you expected
- your OS, terminal, Node version, model and model server
- the relevant part of the log from `~/.shell-ai/logs/` (secrets are already removed from it)

For security problems, see [SECURITY.md](SECURITY.md) instead.
