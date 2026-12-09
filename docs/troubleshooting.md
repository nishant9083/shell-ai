# Troubleshooting

Start with `/doctor`. It checks:
- the model server and the model
- tool and thinking support
- the shells it found
- ripgrep and git
- MCP servers
- the embedding model, if configured

Each problem it finds comes with a suggested fix.

## Connection

**"Cannot connect to Ollama server"**
- Check that Ollama is running: `ollama serve`, or open the Ollama app.
- For a remote server, pass `--url http://host:11434` or set `SHELL_AI_OLLAMA_URL`. On the server, Ollama must listen on the network: set `OLLAMA_HOST=0.0.0.0`.
- When developing in PowerShell, `npm run dev -- --url …` may not pass `--url` through, because PowerShell strips the bare `--`. Set `$env:SHELL_AI_OLLAMA_URL = "http://host:11434"` instead.

**"Model not found"**
- Pull it with `ollama pull <name>`, or choose an installed one with `/model`.

## Model behavior

**The agent describes what it would do instead of using tools**
- The model probably has no tool support. `/model` shows a `no tools` badge for it. Shell AI then uses a text-based tool format, which smaller models follow less reliably. Use a model with tool support, such as Qwen 3 / 3.5 or gpt-oss.

**Answers are empty or cut off**
- Reasoning models sometimes spend all their output on thinking. Shell AI retries without thinking automatically.
- If it keeps happening, raise `maxTokens`, or set `/config think false`.

**It forgets earlier parts of a long task**
- The context window is full and older turns were summarized. Check with `/context`.
- Raise `contextWindow` if your GPU has the memory, for example `/config contextWindow 32768`.
- Ask for work in smaller steps, and let subagents (`task`) do wide searches.

**It loops, repeating the same call**
- Shell AI stops a turn when the same call fails 3 times with the same arguments, or when the agent proposes a call that was denied 3 times. Rephrase the request, or tell the agent what went wrong or what to do instead.

**It is slow**
- `/trace` shows how long each model call and tool call took.
- The first request after loading a model is slower while Ollama loads it into memory.
- A smaller `models.fast` model speeds up summaries and subagents.

**Web search finds nothing**
- `web_search` tries DuckDuckGo, then Bing, then Google, and the error lists what each one returned.
- "DuckDuckGo did not return results (HTTP 202 …)" means DuckDuckGo is rate limiting after many searches in a short time. Wait a minute and try again.
- Google needs JavaScript and rarely returns results to tools; it is only the last fallback.

## Terminal

**Symbols look wrong (boxes, question marks)**
- Use a terminal with Unicode support, such as Windows Terminal, or start with `--ascii`.

**Text is hard to read**
- Try `/theme`: `dark`, `light`, `high-contrast` or `mono`. Set `NO_COLOR=1` to turn colors off.

**The screen looks garbled after resizing**
- Press Ctrl+L to redraw.

**Ctrl+Shift+C or Ctrl+C**
- Copying with Ctrl+Shift+C is safe.
- A single Ctrl+C interrupts the agent or clears the prompt. Quitting needs a second press.

## Logs and debugging

- Log files are in `~/.shell-ai/logs/` (JSON lines, one file per day, kept for 7 days). Secrets such as API keys and tokens are removed before anything is written.
- `/logs` opens a viewer in the app:
  - `1`–`4` filter by level
  - ↑ / ↓ and PgUp / PgDn scroll
  - `q` closes it
- Set `SHELL_AI_LOG_LEVEL=debug` for more detail.
- `/trace` shows the timing of each model call and tool call in recent turns.
- `/prompt` shows the exact system prompt the model receives.
- If Shell AI crashes, it restores the terminal and prints the path of the log file. Please attach the relevant part when you [report an issue](https://github.com/nishant9083/shell-ai/issues).
