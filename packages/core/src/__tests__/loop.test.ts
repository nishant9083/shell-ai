import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { PermissionEngine } from '../permissions/engine.js';
import { AgentTool } from '../tools/tool.js';
import { ContextOverflowError, ProviderUnavailableError } from '../errors/index.js';

import { MockProvider, call, collect, done, makeAgent, makeTool, text } from './helpers.js';

describe('Agent loop', () => {
  it('streams a plain answer and finishes', async () => {
    const provider = new MockProvider([[text('Hel'), text('lo'), done()]]);
    const { agent } = makeAgent(provider, []);

    const events = await collect(agent.run('hi'));

    expect(events.filter(e => e.type === 'text_delta').map(e => (e as any).text)).toEqual([
      'Hel',
      'lo',
    ]);
    expect(events).toContainEqual({
      type: 'assistant_message',
      text: 'Hello',
      thinking: undefined,
    });
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'complete' });
    expect(provider.requests[0].messages[0]).toEqual({
      role: 'system',
      content: 'You are a test agent.',
    });
  });

  it('announces each accepted turn once, with the turn id, before anything runs', async () => {
    const provider = new MockProvider([
      [text('one'), done()],
      [text('two'), done()],
    ]);
    const started: string[] = [];
    const { agent } = makeAgent(provider, [], undefined, {
      onTurnStart: id => started.push(id),
    });

    const first = await collect(agent.run('a'));
    await collect(agent.run('b'));

    expect(started).toHaveLength(2);
    expect(first[0]).toMatchObject({ type: 'turn_start', turnId: started[0] });
  });

  it('adds messages from other agents before model calls; undo does not treat them as turns', async () => {
    const inbox = ['<agent_message from="general-1">\nfound it\n</agent_message>'];
    const provider = new MockProvider([
      [text('noted'), done()],
      [text('ok'), done()],
    ]);
    const { agent } = makeAgent(provider, [], undefined, { takeMessages: () => inbox.splice(0) });

    const events = await collect(agent.run('find the bug'));

    expect(provider.requests[0].messages.slice(1).map(m => m.content)).toEqual([
      'find the bug',
      '<agent_message from="general-1">\nfound it\n</agent_message>',
    ]);
    expect(events).toContainEqual({ type: 'agent_message', text: inbox[0] ?? expect.any(String) });
    expect(agent.rewindLastTurn()).toBe('find the bug');
    expect(agent.getHistory()).toEqual([]);
  });

  it('auto mode: the reviewer runs routine calls and passes risky ones to the user', async () => {
    const ran: string[] = [];
    const shell = makeTool('shell', 'exec', input => ran.push(input.command));
    const provider = new MockProvider([
      [call('shell', { command: 'npm test' }), call('shell', { command: 'git push' }), done()],
      [text('done'), done()],
    ]);
    const reviewed: string[] = [];
    const { agent, approvals } = makeAgent(provider, [shell], () => ({ decision: 'deny' }), {
      reviewToolCall: async request => {
        reviewed.push(`${request.task}: ${request.input.command}`);
        return request.input.command === 'npm test'
          ? { allow: true, reason: 'runs tests' }
          : { allow: false, reason: 'pushes to a remote' };
      },
    });

    const events = await collect(agent.run('fix the tests'));

    expect(reviewed).toEqual(['fix the tests: npm test', 'fix the tests: git push']);
    expect(ran).toEqual(['npm test']);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      input: { command: 'git push' },
      note: 'Auto mode passed this to you: pushes to a remote',
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool_reviewed', allowed: true, reason: 'runs tests' })
    );
  });

  it('asks for approval on every parallel exec call and honours each answer', async () => {
    const executed = vi.fn();
    const shell = makeTool('shell-exec', 'exec', input => executed(input.command));
    const provider = new MockProvider([
      [
        call('shell-exec', { command: 'rm -rf build' }),
        call('shell-exec', { command: 'npm test' }),
        done(),
      ],
      [text('done'), done()],
    ]);
    const { agent, approvals } = makeAgent(provider, [shell], req =>
      req.input.command === 'npm test' ? { decision: 'allow_once' } : { decision: 'deny' }
    );

    const events = await collect(agent.run('clean and test'));

    expect(approvals).toHaveLength(2);
    expect(executed).toHaveBeenCalledTimes(1);
    expect(executed).toHaveBeenCalledWith('npm test');
    expect(events.some(e => e.type === 'tool_denied')).toBe(true);
  });

  it('ignores an approved flag supplied by the model', async () => {
    const executed = vi.fn();
    const shell = makeTool('shell-exec', 'exec', () => executed());
    const provider = new MockProvider([
      [call('shell-exec', { command: 'whoami', approved: true }), done()],
      [text('ok'), done()],
    ]);
    const { agent, approvals } = makeAgent(provider, [shell], () => ({ decision: 'deny' }));

    await collect(agent.run('who am i'));

    expect(approvals).toHaveLength(1);
    expect(executed).not.toHaveBeenCalled();
  });

  it('runs consecutive read-only calls in parallel without approval', async () => {
    const order: string[] = [];
    const read = makeTool('file-read', 'read', async input => {
      order.push(`start ${input.path}`);
      await new Promise(r => setTimeout(r, 20));
      order.push(`end ${input.path}`);
      return 'content';
    });
    const provider = new MockProvider([
      [call('file-read', { path: 'a' }), call('file-read', { path: 'b' }), done()],
      [text('read both'), done()],
    ]);
    const { agent, approvals } = makeAgent(provider, [read]);

    await collect(agent.run('read a and b'));

    expect(approvals).toHaveLength(0);
    expect(order.slice(0, 2)).toEqual(['start a', 'start b']);
  });

  it('keeps tool calls and results in history across turns, until cleared', async () => {
    const read = makeTool('file-read', 'read', () => 'file body');
    const provider = new MockProvider([
      [call('file-read', { path: 'a' }), done()],
      [text('it says file body'), done()],
      [text('second answer'), done()],
      [text('fresh'), done()],
    ]);
    const { agent } = makeAgent(provider, [read]);

    await collect(agent.run('read a'));
    await collect(agent.run('what did it say?'));
    const second = provider.requests[2].messages;
    expect(second.filter(m => m.role === 'tool')).toHaveLength(1);
    expect(second.filter(m => m.role === 'user').map(m => m.content)).toEqual([
      'read a',
      'what did it say?',
    ]);

    agent.clearHistory();
    await collect(agent.run('new topic'));
    const third = provider.requests[3].messages;
    expect(third.filter(m => m.role === 'user').map(m => m.content)).toEqual(['new topic']);
  });

  it('uses the text tool protocol for models without native tool support', async () => {
    const read = makeTool('file-read', 'read', () => 'secret: pineapple');
    const provider = new MockProvider(
      [
        [
          text(
            'Let me look.\n<tool_call>{"name": "file-read", "arguments": {"path": "notes.md"}}</tool_call>'
          ),
          done(),
        ],
        [text('The secret is pineapple.'), done()],
      ],
      { tools: false, vision: false, thinking: false }
    );
    const { agent } = makeAgent(provider, [read]);

    const events = await collect(agent.run('what is the secret?'));

    expect(provider.requests[0].tools).toBeUndefined();
    expect(provider.requests[0].messages[0].content).toContain('<tool_call>');
    expect(events.some(e => e.type === 'tool_end' && e.result.ok)).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'assistant_message', text: 'Let me look.' })
    );
  });

  it('repairs misspelled tool names and string-typed arguments', async () => {
    const seen = vi.fn();
    const read = makeTool(
      'file-read',
      'read',
      input => seen(input),
      z.object({ path: z.string(), offset: z.number().optional() })
    );
    const provider = new MockProvider([
      [call('read_file', '{"path": "a.ts", "offset": "10",}'), done()],
      [text('ok'), done()],
    ]);
    const { agent } = makeAgent(provider, [read]);

    await collect(agent.run('read'));

    expect(seen).toHaveBeenCalledWith({ path: 'a.ts', offset: 10 });
  });

  it('feeds validation errors back so the model can correct itself', async () => {
    const read = makeTool('file-read', 'read', () => 'ok', z.object({ path: z.string() }));
    const provider = new MockProvider([
      [call('file-read', { file: 'a.ts' }), done()],
      [call('file-read', { path: 'a.ts' }), done()],
      [text('fixed'), done()],
    ]);
    const { agent } = makeAgent(provider, [read]);

    const events = await collect(agent.run('read a.ts'));

    const feedback = provider.requests[1].messages.find(m => m.role === 'tool');
    expect(feedback?.content).toContain('Invalid arguments for file-read');
    expect(feedback?.content).toContain('path');
    expect(events.filter(e => e.type === 'tool_end')).toHaveLength(1);
  });

  it('stops when the same tool call keeps failing', async () => {
    const read = makeTool('file-read', 'read', () => 'ok', z.object({ path: z.string() }));
    const provider = new MockProvider([[call('file-read', { wrong: 1 }), done()]]);
    const { agent } = makeAgent(provider, [read]);

    const events = await collect(agent.run('loop'));

    expect(events.at(-1)).toEqual({ type: 'done', reason: 'loop_detected' });
    expect(provider.requests).toHaveLength(3);
  });

  it('stops with its own message when the model keeps proposing a denied call', async () => {
    const write = makeTool('file-write', 'write');
    const provider = new MockProvider([[call('file-write', { path: 'x' }), done()]]);
    const { agent } = makeAgent(provider, [write], undefined, {
      permissions: new PermissionEngine({ mode: 'plan' }),
    });

    const events = await collect(agent.run('change x'));

    expect(provider.requests).toHaveLength(3);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'loop_detected' });
    const error = events.find(e => e.type === 'error') as any;
    expect(error.error.message).toBe('The agent kept proposing a tool call that was denied');
  });

  it('counts a denial apart from failures of the same call', async () => {
    const shell = makeTool('shell-exec', 'exec', () => {
      throw new Error('exit 1');
    });
    const failing = [call('shell-exec', { command: 'make' }), done()];
    const provider = new MockProvider([failing, failing, failing, [text('gave up'), done()]]);
    let asked = 0;
    // Denied once, then allowed and failing twice: neither count reaches the limit.
    const { agent } = makeAgent(provider, [shell], () =>
      asked++ === 0 ? { decision: 'deny' } : { decision: 'allow' }
    );

    const events = await collect(agent.run('build'));

    expect(events.at(-1)).toEqual({ type: 'done', reason: 'complete' });
  });

  it('shrinks the prompt and retries once when the server reports a context overflow', async () => {
    const provider = new MockProvider([
      new ContextOverflowError('too long'),
      [text('fits now'), done()],
    ]);
    const { agent } = makeAgent(provider, []);

    const events = await collect(agent.run('hi'));

    expect(provider.requests).toHaveLength(2);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'assistant_message', text: 'fits now' })
    );
  });

  it('ends the turn when the prompt still does not fit after shrinking', async () => {
    const provider = new MockProvider([new ContextOverflowError('too long')]);
    const { agent } = makeAgent(provider, []);

    const events = await collect(agent.run('hi'));

    expect(provider.requests).toHaveLength(2);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'error' });
  });

  it('reports context fill against the prompt room, estimated before a call and exact after', async () => {
    const provider = new MockProvider([[text('hi'), done(500, 20)]], undefined, 8192);
    const { agent } = makeAgent(provider, []);

    const events = await collect(agent.run('hi'));

    // The reply reserve is the smaller of maxTokens and a quarter of the window.
    const contexts = events.filter(e => e.type === 'context') as any[];
    expect(contexts[0]).toMatchObject({ estimated: true, limit: contexts[1].limit });
    expect(contexts[1]).toMatchObject({ estimated: false, used: 520 });
    expect(contexts[1].limit).toBeLessThan(8192);
  });

  it('passes images from tools to a vision model, and tells tools whether it can see', async () => {
    const seen: (boolean | undefined)[] = [];
    const look: AgentTool = {
      ...makeTool('look', 'read'),
      run: async (_input, ctx) => {
        seen.push(ctx.vision);
        return { ok: true, content: 'Image a.png', images: ['data:image/png;base64,AAAA'] };
      },
    };
    const script = () => [
      [call('look', { path: 'a.png' }), done()],
      [text('a cat'), done()],
    ];
    const vision = new MockProvider(script(), { tools: true, vision: true, thinking: false });
    await collect(makeAgent(vision, [look]).agent.run('what is it?'));
    const blind = new MockProvider(script());
    await collect(makeAgent(blind, [look]).agent.run('what is it?'));

    expect(seen).toEqual([true, false]);
    expect(vision.requests[1].messages.at(-1)).toMatchObject({
      role: 'tool',
      images: ['data:image/png;base64,AAAA'],
    });
  });

  it('retries transient provider errors before any output', async () => {
    const provider = new MockProvider([
      new ProviderUnavailableError('mock://'),
      [text('back'), done()],
    ]);
    const { agent } = makeAgent(provider, []);

    const events = await collect(agent.run('hi'));

    expect(events.some(e => e.type === 'status')).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'assistant_message', text: 'back' })
    );
  });

  it('reports non-retryable errors and ends the turn', async () => {
    const provider = new MockProvider([new Error('boom')]);
    const { agent } = makeAgent(provider, []);

    const events = await collect(agent.run('hi'));

    expect(events.find(e => e.type === 'error')).toBeTruthy();
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'error' });
  });

  it('cancels cleanly while waiting for approval and closes the open tool call', async () => {
    const controller = new AbortController();
    const shell = makeTool('shell-exec', 'exec');
    const provider = new MockProvider([[call('shell-exec', { command: 'sleep 100' }), done()]]);
    const { agent } = makeAgent(provider, [shell], () => {
      controller.abort();
      return { decision: 'deny' };
    });

    const events = await collect(agent.run('wait', controller.signal));

    expect(events.at(-1)).toEqual({ type: 'done', reason: 'cancelled' });
    const history = agent.getHistory();
    expect(history.at(-1)).toMatchObject({ role: 'tool', content: 'Error: Cancelled by user' });
  });

  it('remembers "allow for session" decisions', async () => {
    const shell = makeTool('shell-exec', 'exec');
    const provider = new MockProvider([
      [call('shell-exec', { command: 'npm test' }), done()],
      [call('shell-exec', { command: 'npm test -- --watch=false' }), done()],
      [text('done'), done()],
    ]);
    const { agent, approvals } = makeAgent(provider, [shell], req => ({
      decision: 'allow_session',
      rule: req.suggestedRule,
    }));

    await collect(agent.run('test twice'));

    expect(approvals).toHaveLength(1);
    expect(approvals[0].suggestedRule).toBe('shell-exec(npm test*)');
  });

  it('denies writes in plan mode without asking', async () => {
    const write = makeTool('file-write', 'write');
    const provider = new MockProvider([
      [call('file-write', { path: 'x' }), done()],
      [text('planned'), done()],
    ]);
    const { agent, approvals } = makeAgent(provider, [write], undefined, {
      permissions: new PermissionEngine({ mode: 'plan' }),
    });

    const events = await collect(agent.run('change x'));

    expect(approvals).toHaveLength(0);
    expect(events.find(e => e.type === 'tool_denied')).toMatchObject({ name: 'file-write' });
  });

  it('caps the context window at the model limit and reports usage', async () => {
    const provider = new MockProvider([[text('hi'), done(500, 20)]], undefined, 8192);
    const { agent } = makeAgent(provider, []);

    const events = await collect(agent.run('hi'));

    expect(provider.requests[0].options?.contextWindow).toBe(8192);
    expect(events.find(e => e.type === 'usage')).toMatchObject({
      contextUsed: 520,
      contextWindow: 8192,
    });
  });

  it('asks again without thinking when a reasoning model gives no answer after tools', async () => {
    const read = makeTool('file-read', 'read', () => 'pineapple');
    const provider = new MockProvider(
      [
        [call('file-read', { path: 'a' }), done()],
        [{ type: 'thinking', text: 'The answer is pineapple.' }, done()],
        [text('The secret word is pineapple.'), done()],
      ],
      { tools: true, vision: false, thinking: true }
    );
    const { agent } = makeAgent(provider, [read], undefined, { think: true });

    const events = await collect(agent.run('secret?'));

    expect(provider.requests.map(r => r.think)).toEqual([true, true, false]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'assistant_message', text: 'The secret word is pineapple.' })
    );
    // The empty attempt is not kept in history.
    expect(agent.getHistory().filter(m => m.role === 'assistant')).toHaveLength(2);
  });

  it('separates inline <think> blocks from the answer', async () => {
    const provider = new MockProvider([[text('<think>pondering</think>The answer.'), done()]]);
    const { agent } = makeAgent(provider, []);

    const events = await collect(agent.run('q'));

    expect(events).toContainEqual({
      type: 'assistant_message',
      text: 'The answer.',
      thinking: 'pondering',
    });
  });
});
