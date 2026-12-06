import { describe, expect, it } from 'vitest';

import { describeToolCall } from '../agent/approval.js';

describe('describeToolCall', () => {
  it('shows the command, shell and purpose', () => {
    const text = describeToolCall('shell', {
      command: 'npm test',
      shell: 'pwsh',
      description: 'Run the unit tests',
    });
    expect(text).toContain('npm test');
    expect(text).toContain('shell: pwsh');
    expect(text).toContain('Run the unit tests');
  });

  it('previews file content and truncates long files', () => {
    const content = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const text = describeToolCall('write_file', { path: '/tmp/a.txt', content });
    expect(text).toContain('/tmp/a.txt');
    expect(text).toContain('+ line 0');
    expect(text).not.toContain('line 49');
    expect(text).toContain('50 lines total');
  });

  it('shows edits as removed and added text', () => {
    const text = describeToolCall('edit_file', { path: 'x.ts', old_string: 'foo', new_string: 'bar' });
    expect(text).toContain('- foo');
    expect(text).toContain('+ bar');
  });

  it('summarizes multi_edit changes', () => {
    const text = describeToolCall('multi_edit', {
      path: 'x.ts',
      edits: [
        { old_string: 'a', new_string: 'b' },
        { old_string: 'c', new_string: 'd' },
      ],
    });
    expect(text).toContain('2 changes');
    expect(text).toContain('Change 2');
  });
});
