import { describe, expect, it } from 'vitest';

import { describeToolCall } from '../agent/approval.js';

describe('describeToolCall', () => {
  it('shows the shell command', () => {
    expect(describeToolCall('shell-exec', { command: 'npm test' })).toContain('npm test');
  });

  it('previews file content and truncates long files', () => {
    const content = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const text = describeToolCall('file-write', { path: '/tmp/a.txt', content });
    expect(text).toContain('/tmp/a.txt');
    expect(text).toContain('+ line 0');
    expect(text).not.toContain('line 49');
    expect(text).toContain('50 lines total');
  });

  it('shows find-replace as removed and added text', () => {
    const text = describeToolCall('file-edit', {
      path: 'x.ts',
      operation: 'find-replace',
      searchPattern: 'foo',
      replaceWith: 'bar',
    });
    expect(text).toContain('- foo');
    expect(text).toContain('+ bar');
  });
});
