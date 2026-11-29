import { describe, expect, it } from 'vitest';

import {
  coerceArguments,
  extractTextToolCalls,
  normalizeArguments,
  parseLenientJSON,
  resolveToolName,
} from '../provider/toolcall-repair.js';

const tools = ['file-read', 'file-write', 'shell-exec', 'search-file-content'];

describe('parseLenientJSON', () => {
  it('handles trailing commas, fences, single quotes and bare keys', () => {
    expect(parseLenientJSON('{"a": 1,}')).toEqual({ a: 1 });
    expect(parseLenientJSON('```json\n{"a": [1, 2,]}\n```')).toEqual({ a: [1, 2] });
    expect(parseLenientJSON("{path: 'src/a.ts'}")).toEqual({ path: 'src/a.ts' });
  });

  it('returns undefined for hopeless input', () => {
    expect(parseLenientJSON('not json at all')).toBeUndefined();
  });
});

describe('normalizeArguments', () => {
  it('passes objects through and parses strings', () => {
    expect(normalizeArguments({ a: 1 })).toEqual({ ok: true, value: { a: 1 } });
    expect(normalizeArguments('{"a": 1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(normalizeArguments('')).toEqual({ ok: true, value: {} });
    expect(normalizeArguments('[1,2]').ok).toBe(false);
  });
});

describe('resolveToolName', () => {
  it.each([
    ['file-read', 'file-read'],
    ['file_read', 'file-read'],
    ['read_file', 'file-read'],
    ['File-Read', 'file-read'],
    ['shel-exec', 'shell-exec'],
  ])('%s -> %s', (input, expected) => expect(resolveToolName(input, tools)).toBe(expected));

  it('gives up on unrelated names', () => {
    expect(resolveToolName('deploy-to-prod', tools)).toBeUndefined();
  });
});

describe('coerceArguments', () => {
  const schema = {
    properties: {
      n: { type: 'number' },
      flag: { type: 'boolean' },
      list: { type: 'array' },
      name: { type: 'string' },
    },
  };

  it('coerces values to the declared types', () => {
    expect(coerceArguments({ n: '5', flag: 'true', list: '["a"]', name: 42 }, schema)).toEqual({
      n: 5,
      flag: true,
      list: ['a'],
      name: '42',
    });
  });

  it('wraps a bare string into an array', () => {
    expect(coerceArguments({ list: 'a.ts' }, schema)).toEqual({ list: ['a.ts'] });
  });
});

describe('extractTextToolCalls', () => {
  it('extracts <tool_call> blocks and leaves the prose', () => {
    const { calls, text } = extractTextToolCalls(
      'Reading it.\n<tool_call>{"name": "read_file", "arguments": {"path": "a"}}</tool_call>',
      tools
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: 'file-read', arguments: { path: 'a' } });
    expect(text).toBe('Reading it.');
  });

  it('extracts fenced JSON calls', () => {
    const { calls } = extractTextToolCalls(
      '```json\n{"name": "shell-exec", "arguments": {"command": "ls"}}\n```',
      tools
    );
    expect(calls[0]).toMatchObject({ name: 'shell-exec', arguments: { command: 'ls' } });
  });

  it('ignores ordinary code blocks', () => {
    const input = 'Example:\n```json\n{"version": "1.0.0"}\n```';
    expect(extractTextToolCalls(input, tools)).toEqual({ calls: [], text: input });
  });
});
