import { describe, expect, it } from 'vitest';

import { buildPrompt, runHeadless } from '../cli/headless.js';
import {
  MockProvider,
  call,
  done,
  makeAgent,
  makeTool,
  text,
} from '../../../core/src/__tests__/helpers.js';

function sink() {
  let out = '';
  return {
    write: (s: string) => (out += s),
    get value() {
      return out;
    },
  };
}

describe('headless mode', () => {
  it('streams the answer as plain text', async () => {
    const { agent } = makeAgent(new MockProvider([[text('Hello '), text('world'), done()]]), []);
    const stdout = sink();
    const stderr = sink();

    const result = await runHeadless(agent as any, 'hi', { format: 'text', stdout, stderr });

    expect(stdout.value).toBe('Hello world\n');
    expect(result).toEqual({ exitCode: 0, reason: 'complete' });
  });

  it('emits one JSON object per event in stream-json', async () => {
    const { agent } = makeAgent(new MockProvider([[text('ok'), done()]]), []);
    const stdout = sink();

    await runHeadless(agent as any, 'hi', { format: 'stream-json', stdout, stderr: sink() });

    const events = stdout.value
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(events[0].type).toBe('turn_start');
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'complete' });
  });

  it('keeps going while background subagents reply, handing each reply to the agent', async () => {
    const provider = new MockProvider([
      [text('Started it.'), done()],
      [text('All finished.'), done()],
    ]);
    const { agent } = makeAgent(provider, []);
    const replies = ['Update from your background subagents: general-1 replied'];

    await runHeadless(agent as any, 'go', {
      format: 'json',
      stdout: sink(),
      stderr: sink(),
      nextTurn: async () => replies.shift(),
    });

    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1].messages.at(-1)?.content).toContain('general-1 replied');
  });

  it('prints a final JSON result with usage', async () => {
    const { agent } = makeAgent(new MockProvider([[text('answer'), done(40, 2)]]), []);
    const stdout = sink();

    await runHeadless(agent as any, 'q', { format: 'json', stdout, stderr: sink() });

    const result = JSON.parse(stdout.value);
    expect(result).toMatchObject({
      result: 'answer',
      reason: 'complete',
      usage: { promptTokens: 40 },
    });
  });

  it('denies tool calls that need approval and reports them', async () => {
    const shell = makeTool('shell-exec', 'exec');
    const provider = new MockProvider([
      [call('shell-exec', { command: 'make deploy' }), done()],
      [text('I could not run it.'), done()],
    ]);
    const { agent } = makeAgent(provider, [shell], () => ({ decision: 'deny' }));
    const stderr = sink();

    const result = await runHeadless(agent as any, 'deploy', {
      format: 'text',
      stdout: sink(),
      stderr,
    });

    expect(stderr.value).toContain('[denied] shell-exec');
    expect(result.exitCode).toBe(0);
  });

  it('explains non-interactive denials to the user and the model', async () => {
    const shell = makeTool('shell-exec', 'exec');
    const provider = new MockProvider([
      [call('shell-exec', { command: 'make deploy' }), done()],
      [text('I could not run it.'), done()],
    ]);
    const { agent } = makeAgent(provider, [shell], () => ({
      decision: 'deny',
      reason: 'needs approval in non-interactive mode',
      modelMessage: 'Nobody can approve this here.',
    }));
    const stderr = sink();
    await runHeadless(agent as any, 'deploy', { format: 'text', stdout: sink(), stderr });

    expect(stderr.value).toContain('[denied] shell-exec: needs approval in non-interactive mode');
    const toolMessage = provider.requests[1].messages.find(m => m.role === 'tool');
    expect(toolMessage?.content).toContain('Nobody can approve this here.');
  });

  it('returns a non-zero exit code on errors', async () => {
    const { agent } = makeAgent(new MockProvider([new Error('boom')]), []);
    const result = await runHeadless(agent as any, 'x', {
      format: 'text',
      stdout: sink(),
      stderr: sink(),
    });
    expect(result.exitCode).toBe(1);
  });

  it('appends piped stdin to the prompt', () => {
    expect(buildPrompt('explain', '')).toBe('explain');
    expect(buildPrompt('explain', 'stack trace\n')).toBe(
      'explain\n\n<stdin>\nstack trace\n</stdin>'
    );
  });
});
