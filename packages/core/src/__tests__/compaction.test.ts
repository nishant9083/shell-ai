import { describe, expect, it } from 'vitest';

import { ProviderMessage } from '../provider/types.js';
import {
  extractSnapshot,
  pruneToolOutputs,
  recentTurnsStart,
  renderTranscript,
} from '../context/compaction.js';

import { MockProvider, call, collect, done, makeAgent, makeTool, text } from './helpers.js';

const big = (n: number) => 'x'.repeat(n);

describe('compaction helpers', () => {
  it('prunes old images from tool results, even short ones', () => {
    const { messages, pruned } = pruneToolOutputs(
      [
        { role: 'tool', toolCallId: 'a', toolName: 'read_file', content: 'Image', images: ['x'] },
        { role: 'tool', toolCallId: 'b', toolName: 'read_file', content: 'Image', images: ['y'] },
      ],
      1
    );

    expect(pruned).toBe(1);
    expect(messages[0]).not.toHaveProperty('images');
    expect(messages[0].content).toContain('Earlier image from read_file');
    expect(messages[1]).toHaveProperty('images');
  });

  const messages: ProviderMessage[] = [
    { role: 'user', content: 'one' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'file-read', arguments: {} }] },
    { role: 'tool', toolCallId: 'a', toolName: 'file-read', content: big(2000) },
    { role: 'user', content: 'two' },
    { role: 'assistant', content: 'ok' },
  ];

  it('finds where recent turns start', () => {
    expect(recentTurnsStart(messages, 1)).toBe(3);
    expect(recentTurnsStart(messages, 5)).toBe(0);
    expect(recentTurnsStart(messages, 0)).toBe(messages.length);
  });

  it('prunes large tool outputs before a boundary', () => {
    const { messages: out, pruned } = pruneToolOutputs(messages, 3);
    expect(pruned).toBe(1);
    expect(out[2].content).toMatch(/^\[Earlier output of file-read removed/);
    expect(pruneToolOutputs(out, 3).pruned).toBe(0); // idempotent
  });

  it('renders a transcript and extracts the snapshot', () => {
    expect(renderTranscript(messages, 50)).toContain('TOOL RESULT (file-read)');
    expect(
      extractSnapshot('<scratchpad>notes</scratchpad>\n<state_snapshot>S</state_snapshot>')
    ).toBe('<state_snapshot>S</state_snapshot>');
  });
});

describe('Agent compaction and session hooks', () => {
  it('prunes old tool outputs automatically near the context limit', async () => {
    const read = makeTool('file-read', 'read', () => big(6000));
    const provider = new MockProvider(
      [
        [call('file-read', { path: 'a' }), done()],
        [text('read a'), done()],
        [call('file-read', { path: 'b' }), done()],
        [text('read b'), done()],
        [text('answer'), done()],
      ],
      undefined,
      4096
    );
    const { agent } = makeAgent(provider, [read]);

    await collect(agent.run('read a'));
    await collect(agent.run('read b'));
    const events = await collect(agent.run('summarize'));

    expect(events.find(e => e.type === 'compaction')).toMatchObject({ method: 'prune' });
    const last = provider.requests.at(-1)!.messages;
    expect(last.some(m => m.role === 'tool' && m.content.startsWith('[Earlier output of'))).toBe(
      true
    );
  });

  it('does not summarize on every step when the current turn is what is large', async () => {
    const read = makeTool('file-read', 'read', () => big(5000));
    const steps = Array.from({ length: 5 }, (_, i) => [
      call('file-read', { path: `f${i}` }),
      done(),
    ]);
    const provider = new MockProvider(
      [
        [text('hello'), done()],
        [text('fine'), done()],
        [text('sure'), done()],
        ...steps,
        [text('answer'), done()],
      ],
      undefined,
      4096
    );
    const { agent } = makeAgent(provider, [read]);

    // Short earlier turns: there is something older to summarize, but too little to help.
    await collect(agent.run('hi'));
    await collect(agent.run('how are you'));
    await collect(agent.run('ok'));
    const events = await collect(agent.run('read five files'));

    const summaryCalls = provider.requests.filter(r =>
      r.messages.some(m => m.content.includes('Summarize the conversation below'))
    );
    expect(summaryCalls).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'complete' });
  });

  it('summarizes older turns on demand and keeps recent ones', async () => {
    const provider = new MockProvider([
      [text(`first answer ${big(3000)}`), done()],
      [text('second answer'), done()],
      [text('<state_snapshot><overall_goal>Build X</overall_goal></state_snapshot>'), done()],
      [text('continuing'), done()],
    ]);
    const replaced: ProviderMessage[][] = [];
    const { agent } = makeAgent(provider, [], undefined, {
      keepRecentTurns: 1,
      onHistoryReplaced: h => replaced.push(h),
    });

    await collect(agent.run('first question'));
    await collect(agent.run('second question'));
    const events = await collect(agent.compact());

    expect(events.find(e => e.type === 'compaction')).toMatchObject({ method: 'summary' });
    const history = agent.getHistory();
    expect(history[0].content).toContain('<state_snapshot><overall_goal>Build X');
    expect(history.some(m => m.content === 'second question')).toBe(true);
    expect(history.some(m => m.content === 'first question')).toBe(false);
    expect(replaced).toHaveLength(1);
    expect(provider.requests[2].tools).toBeUndefined();
  });

  it('keeps the original history when the summary would not be smaller', async () => {
    const provider = new MockProvider([
      [text('a'), done()],
      [text('b'), done()],
      [text(`<state_snapshot>${big(4000)}</state_snapshot>`), done()],
    ]);
    const { agent } = makeAgent(provider, [], undefined, { keepRecentTurns: 1 });
    await collect(agent.run('one'));
    await collect(agent.run('two'));
    const before = agent.getHistory();

    const iterator = agent.compact();
    let step = await iterator.next();
    while (!step.done) step = await iterator.next();

    expect(step.value).toBe(false);
    expect(agent.getHistory()).toEqual(before);
  });

  it('reports finished turns and applies prepareUserMessage', async () => {
    const provider = new MockProvider([[text('hi'), done()]]);
    const turns: ProviderMessage[][] = [];
    const { agent } = makeAgent(provider, [], undefined, {
      prepareUserMessage: input => `<memory>\n- likes tea\n</memory>\n\n${input}`,
      onTurnComplete: messages => turns.push(messages),
    });

    await collect(agent.run('hello'));

    expect(provider.requests[0].messages[1].content).toContain('likes tea');
    expect(turns).toHaveLength(1);
    expect(turns[0].map(m => m.role)).toEqual(['user', 'assistant']);
  });

  it('restores history with loadHistory', async () => {
    const provider = new MockProvider([[text('yes'), done()]]);
    const { agent } = makeAgent(provider, []);
    agent.loadHistory([
      { role: 'user', content: 'my name is Sam' },
      { role: 'assistant', content: 'Hi Sam' },
    ]);

    await collect(agent.run('what is my name?'));

    expect(provider.requests[0].messages.map(m => m.content)).toContain('my name is Sam');
  });
});
