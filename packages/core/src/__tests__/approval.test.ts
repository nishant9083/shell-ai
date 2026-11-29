import { describe, expect, it } from 'vitest';

import { describeToolCall, requiresApproval } from '../agent/approval.js';

describe('requiresApproval', () => {
  it('requires approval for shell, file writes and edits', () => {
    expect(requiresApproval('shell-exec', { command: 'ls' })).toBe(true);
    expect(requiresApproval('file-write', { path: 'a', content: '' })).toBe(true);
    expect(requiresApproval('file-edit', { path: 'a' })).toBe(true);
  });

  it('requires approval for MCP tools', () => {
    expect(requiresApproval('mcp-github-create_issue', {})).toBe(true);
  });

  it('requires approval for grep-replace unless it is a dry run', () => {
    expect(requiresApproval('grep-replace', { pattern: 'a', replacement: 'b' })).toBe(true);
    expect(requiresApproval('grep-replace', { pattern: 'a', replacement: 'b', dryRun: true })).toBe(
      false
    );
  });

  it('does not require approval for read-only tools', () => {
    expect(requiresApproval('file-read', { path: 'a' })).toBe(false);
    expect(requiresApproval('search-file-content', {})).toBe(false);
  });

  it('ignores a model-supplied approved flag', () => {
    expect(requiresApproval('shell-exec', { command: 'rm -rf /', approved: true })).toBe(true);
  });
});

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
