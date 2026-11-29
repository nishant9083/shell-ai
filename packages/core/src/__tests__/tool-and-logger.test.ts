import * as os from 'os';
import * as path from 'path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { defineEnvelopeTool, normalizeToolOutput, truncateOutput } from '../tools/tool.js';
import { Logger, redact, redactString } from '../utils/logger.js';

describe('defineEnvelopeTool', () => {
  const tool = defineEnvelopeTool({
    name: 'web_search',
    description: 'Search the web',
    schema: z.object({ path: z.string().describe('File path'), limit: z.number().default(10) }),
    func: async ({ path: p }) => JSON.stringify({ success: true, data: { content: `body of ${p}` } }),
  });

  it('exposes a clean JSON schema and infers the kind', () => {
    expect(tool.kind).toBe('network');
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: { path: { type: 'string', description: 'File path' } },
      required: ['path'],
    });
    expect(tool.parameters).not.toHaveProperty('$schema');
  });

  it('validates with zod and applies defaults', () => {
    expect(tool.validate({ path: 'a' })).toEqual({ ok: true, value: { path: 'a', limit: 10 } });
    const bad = tool.validate({});
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues).toContain('path');
  });

  it('normalizes v1 envelopes into results', async () => {
    const result = await tool.run({ path: 'x', limit: 1 }, { signal: new AbortController().signal, cwd: '.' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('body of x');
  });
});

describe('normalizeToolOutput', () => {
  it('handles failures, objects and plain strings', () => {
    expect(normalizeToolOutput({ success: false, error: 'nope' })).toMatchObject({ ok: false, error: 'nope' });
    expect(normalizeToolOutput('plain text')).toEqual({ ok: true, content: 'plain text' });
  });

  it('truncates long output, keeping head and tail', () => {
    const long = `HEAD${'x'.repeat(50_000)}TAIL`;
    const out = truncateOutput(long, 1000);
    expect(out.length).toBeLessThan(1100);
    expect(out.startsWith('HEAD')).toBe(true);
    expect(out.endsWith('TAIL')).toBe(true);
  });
});

describe('logger redaction', () => {
  it('redacts secret values and secret-named fields', () => {
    expect(redactString('token ghp_abcdefghijklmnopqrstuvwxyz123456 here')).toBe('token [REDACTED] here');
    expect(redactString('Authorization: Bearer abc.def.ghi123')).toContain('[REDACTED]');
    expect(redact({ apiKey: 'k', nested: { password: 'p', ok: 'visible' } })).toEqual({
      apiKey: '[REDACTED]',
      nested: { password: '[REDACTED]', ok: 'visible' },
    });
    // Token counts are numbers, not secrets.
    expect(redact({ promptTokens: 900, maxTokens: 2048, token: 'abc' })).toEqual({
      promptTokens: 900,
      maxTokens: 2048,
      token: '[REDACTED]',
    });
  });

  it('writes redacted JSON lines to the log file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-ai-logs-'));
    const logger = Logger.getInstance();
    const file = logger.enableFileLogging(dir)!;
    logger.setContext({ sessionId: 'test1234' });
    logger.info('hello', 'test', { token: 'secret-value' });
    await logger.close();

    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(lines.at(-1)).toMatchObject({
      level: 'info',
      msg: 'hello',
      component: 'test',
      sessionId: 'test1234',
      data: { token: '[REDACTED]' },
    });
    await fs.remove(dir);
  });
});
