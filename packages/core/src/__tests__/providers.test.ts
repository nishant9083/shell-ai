import { describe, expect, it } from 'vitest';

import { ModelNotFoundError, ProviderUnavailableError } from '../errors/index.js';
import { mapOllamaError } from '../provider/ollama.js';
import { OpenAICompatProvider, parseSSE } from '../provider/openai-compat.js';
import { StreamChunk } from '../provider/types.js';

async function* bytes(...parts: string[]): AsyncGenerator<Uint8Array> {
  const enc = new TextEncoder();
  for (const p of parts) yield enc.encode(p);
}

function sseResponse(events: unknown[]): Response {
  const body = events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('parseSSE', () => {
  it('splits events across chunk boundaries', async () => {
    const out: string[] = [];
    for await (const d of parseSSE(bytes('data: {"a"', ':1}\n\nda', 'ta: [DONE]\n\n'))) out.push(d);
    expect(out).toEqual(['{"a":1}', '[DONE]']);
  });
});

describe('OpenAICompatProvider', () => {
  it('streams text and assembles tool calls from deltas', async () => {
    const fetchImpl = (async () =>
      sseResponse([
        { choices: [{ delta: { content: 'Hi ' } }] },
        { choices: [{ delta: { content: 'there' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'file-read', arguments: '{"pa' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } },
        '[DONE]',
      ])) as unknown as typeof fetch;
    const provider = new OpenAICompatProvider({ baseUrl: 'http://localhost:1234/v1', fetchImpl });

    const chunks: StreamChunk[] = [];
    for await (const c of provider.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })) {
      chunks.push(c);
    }

    expect(chunks.filter(c => c.type === 'text').map(c => (c as any).text).join('')).toBe('Hi there');
    expect(chunks.find(c => c.type === 'tool_call')).toMatchObject({
      call: { id: 't1', name: 'file-read', arguments: { path: 'a' } },
    });
    expect(chunks.at(-1)).toMatchObject({ type: 'done', usage: { promptTokens: 12, completionTokens: 5 } });
  });

  it('maps connection failures to ProviderUnavailableError', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const provider = new OpenAICompatProvider({ baseUrl: 'http://localhost:1', fetchImpl });
    await expect(provider.listModels()).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('OllamaProvider request', () => {
  it('sends earlier thinking back on assistant tool-call messages', async () => {
    const { OllamaProvider } = await import('../provider/ollama.js');
    const provider = new OllamaProvider({ baseUrl: 'http://localhost:1' });
    let sent: any;
    (provider as any).client = {
      chat: async (req: any) => {
        sent = req;
        return Object.assign((async function* () {})(), { abort() {} });
      },
    };
    const iter = provider.chat({
      model: 'm',
      think: false,
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: '',
          thinking: 'I should read the file',
          toolCalls: [{ id: 'a', name: 'file-read', arguments: { path: 'x' } }],
        },
        { role: 'tool', toolCallId: 'a', toolName: 'file-read', content: 'body' },
      ],
    });
    for await (const _ of iter) void _;
    expect(sent.messages[1]).toMatchObject({ role: 'assistant', thinking: 'I should read the file' });
    expect(sent.messages[2]).toMatchObject({ role: 'tool', tool_name: 'file-read' });
    expect(sent.think).toBe(false);
  });
});

describe('mapOllamaError', () => {
  it('recognizes missing models and unreachable servers', () => {
    expect(mapOllamaError({ status_code: 404, message: 'model not found' }, 'u', 'qwen')).toBeInstanceOf(
      ModelNotFoundError
    );
    expect(mapOllamaError(new TypeError('fetch failed'), 'u')).toBeInstanceOf(ProviderUnavailableError);
    expect(mapOllamaError({ status_code: 503, message: 'busy' }, 'u').retryable).toBe(true);
  });
});
