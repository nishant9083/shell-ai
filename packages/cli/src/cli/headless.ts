import { Agent, AgentEvent, TurnEndReason } from '@shell-ai/core';

/**
 * Non-interactive mode: run one prompt, print the result, exit.
 *
 *   sai -p "explain src/index.ts"
 *   cat error.log | sai -p "what went wrong?"
 *   sai -p "fix the failing test" --mode acceptEdits --output-format stream-json
 *
 * Tool calls that would need approval are denied unless the permission mode or allow
 * rules permit them, since nobody is there to answer.
 */

export type OutputFormat = 'text' | 'json' | 'stream-json';
export const OUTPUT_FORMATS: OutputFormat[] = ['text', 'json', 'stream-json'];

export interface HeadlessResult {
  exitCode: number;
  reason: TurnEndReason;
}

interface Writer {
  write(chunk: string): unknown;
}

export const EXIT_CODES: Record<TurnEndReason, number> = {
  complete: 0,
  error: 1,
  max_steps: 2,
  loop_detected: 3,
  cancelled: 130,
};

/** Read piped stdin, if any. */
export async function readStdin(stream: NodeJS.ReadStream = process.stdin): Promise<string> {
  if (stream.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export function buildPrompt(prompt: string, stdinText: string): string {
  const piped = stdinText.trim();
  if (!piped) return prompt;
  return `${prompt}\n\n<stdin>\n${piped}\n</stdin>`;
}

export async function runHeadless(
  agent: Agent,
  prompt: string,
  options: {
    format: OutputFormat;
    signal?: AbortSignal;
    stdout?: Writer;
    stderr?: Writer;
    /**
     * After a turn: wait for background subagents and return the input of a turn that hands
     * their replies to the agent, or undefined when there is nothing left to do.
     */
    nextTurn?: () => Promise<string | undefined>;
  }
): Promise<HeadlessResult> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const events: AgentEvent[] = [];
  const answer: string[] = [];
  let reason: TurnEndReason = 'complete';

  // A run does not end while background subagents are still working: their replies go to
  // the agent in another turn.
  let input: string | undefined = prompt;
  while (input !== undefined) {
    await runTurn(input);
    input =
      reason === 'complete' && !options.signal?.aborted ? await options.nextTurn?.() : undefined;
  }

  async function runTurn(turnInput: string): Promise<void> {
    for await (const event of agent.run(turnInput, options.signal)) {
      if (options.format === 'stream-json') {
        stdout.write(`${JSON.stringify(serialize(event))}\n`);
      } else if (options.format === 'json') {
        if (event.type !== 'text_delta' && event.type !== 'thinking_delta') events.push(event);
      } else if (event.type === 'text_delta') {
        // Text mode streams the answer as it is generated.
        stdout.write(event.text);
      }

      if (event.type === 'assistant_message') answer.push(event.text);
      if (event.type === 'tool_start' && options.format === 'text') {
        stderr.write(`\n[tool] ${event.name}\n`);
      }
      if (event.type === 'tool_denied' && options.format === 'text') {
        stderr.write(`\n[denied] ${event.name}: ${event.reason}\n`);
      }
      if (event.type === 'error' && options.format === 'text') {
        stderr.write(`\nError: ${event.error.toDisplayString()}\n`);
      }
      if (event.type === 'done') reason = event.reason;
    }
  }

  if (options.format === 'text') stdout.write('\n');
  if (options.format === 'json') {
    const usage = [...events].reverse().find(e => e.type === 'usage');
    stdout.write(
      `${JSON.stringify(
        {
          result: answer.join('\n\n'),
          reason,
          model: agent.getModel(),
          usage: usage && usage.type === 'usage' ? usage.usage : undefined,
          events: events.map(serialize),
        },
        null,
        2
      )}\n`
    );
  }
  return { exitCode: EXIT_CODES[reason], reason };
}

/** Make an event JSON-safe (errors are class instances). */
function serialize(event: AgentEvent): unknown {
  if (event.type === 'error') {
    return {
      type: 'error',
      error: { code: event.error.code, message: event.error.message, hint: event.error.hint },
    };
  }
  return event;
}
