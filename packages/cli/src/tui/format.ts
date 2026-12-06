import * as path from 'path';

import stringWidth from 'string-width';

/** Shorten text to `max` columns with an ellipsis at the end. */
export function truncateEnd(text: string, max: number, ellipsis = '…'): string {
  if (max <= 0) return '';
  if (stringWidth(text) <= max) return text;
  let out = '';
  for (const ch of Array.from(text)) {
    if (stringWidth(out + ch + ellipsis) > max) break;
    out += ch;
  }
  return out + ellipsis;
}

/** Shorten a path in the middle, keeping the file name: src/…/deep/file.ts */
export function truncateMiddle(text: string, max: number, ellipsis = '…'): string {
  if (stringWidth(text) <= max) return text;
  if (max <= ellipsis.length + 2) return truncateEnd(text, max, ellipsis);
  const keepEnd = Math.ceil((max - ellipsis.length) * 0.6);
  const keepStart = max - ellipsis.length - keepEnd;
  return text.slice(0, keepStart) + ellipsis + text.slice(text.length - keepEnd);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

/** Path for display: relative to cwd when inside it. */
export function shortPath(p: string, cwd = process.cwd()): string {
  if (!p) return p;
  const abs = path.resolve(cwd, p);
  const rel = path.relative(cwd, abs);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : abs;
}

export interface ToolSummary {
  /** Short verb shown in the tool line, e.g. "Read", "Run". */
  verb: string;
  /** What the tool acted on: a path, command, pattern or URL. */
  target: string;
}

/** Human summary of a tool call from its name and input. */
export function summarizeTool(
  name: string,
  input: Record<string, unknown>,
  cwd = process.cwd()
): ToolSummary {
  const str = (v: unknown) =>
    typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v);
  const where = (p: unknown) => (p && p !== '.' ? ` in ${shortPath(str(p), cwd)}` : '');
  switch (name) {
    case 'read_file': {
      const from = Number(input.offset) || 0;
      const count = Number(input.limit) || 0;
      const range =
        from && count ? ` (lines ${from}–${from + count - 1})` : from ? ` (from line ${from})` : '';
      return { verb: 'Read', target: shortPath(str(input.path), cwd) + range };
    }
    case 'write_file':
      return { verb: 'Write', target: shortPath(str(input.path), cwd) };
    case 'edit_file':
      return { verb: 'Edit', target: shortPath(str(input.path), cwd) };
    case 'multi_edit': {
      const n = Array.isArray(input.edits) ? input.edits.length : 0;
      return {
        verb: 'Edit',
        target: shortPath(str(input.path), cwd) + (n > 1 ? ` (${n} edits)` : ''),
      };
    }
    case 'list_dir':
      return { verb: 'List', target: shortPath(str(input.path ?? '.'), cwd) || '.' };
    case 'glob':
      return { verb: 'Find', target: str(input.pattern) + where(input.path) };
    case 'grep': {
      const filter = input.glob
        ? ` (${str(input.glob)})`
        : input.type
          ? ` (${str(input.type)})`
          : '';
      return { verb: 'Search', target: `/${str(input.pattern)}/${where(input.path)}${filter}` };
    }
    case 'shell':
      return {
        verb: input.run_in_background ? 'Start' : 'Run',
        target: str(input.command).replace(/\s+/g, ' ').trim(),
      };
    case 'shell_output':
      return { verb: 'Check', target: `job ${str(input.id)}` };
    case 'shell_kill':
      return { verb: 'Stop', target: `job ${str(input.id)}` };
    case 'todo_write':
      return { verb: 'Plan', target: 'update checklist' };
    case 'web_fetch':
      return { verb: 'Fetch', target: str(input.url) };
    case 'web_search':
    case 'wikipedia_search':
      return { verb: 'Search web', target: str(input.query) };
    case 'semantic_search':
      return { verb: 'Search code', target: `"${str(input.query)}"` };
    case 'repo_map':
      return { verb: 'Map', target: input.path ? shortPath(str(input.path), cwd) : 'repository' };
    case 'task':
      return {
        verb: 'Delegate',
        target: `${input.agent ? `${str(input.agent)}: ` : ''}${str(input.description ?? input.prompt)}`,
      };
    case 'skill':
      return { verb: 'Use skill', target: str(input.name) };
    case 'memory_add':
      return { verb: 'Remember', target: str(input.content) };
    case 'memory_search':
      return { verb: 'Recall', target: str(input.query) };
    case 'memory_list':
      return { verb: 'Recall', target: 'all memories' };
    case 'memory_delete':
      return { verb: 'Forget', target: str(input.id) };
    default: {
      const mcp = name.match(/^mcp__(.+?)__(.+)$/);
      const label = mcp ? `${mcp[1]} › ${mcp[2]}` : name.replace(/^mcp-/, 'MCP ');
      const first = Object.values(input).find(v => typeof v === 'string' && v) as
        | string
        | undefined;
      return { verb: label, target: first ? first.replace(/\s+/g, ' ').trim() : '' };
    }
  }
}

/** Last `n` non-empty lines of text. */
export function tailLines(text: string, n: number): string[] {
  const lines = text.replace(/\r/g, '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-n);
}

/** Remove parts of streamed text that should not be shown (thinking tags, tool-call blocks). */
export function visibleStreamText(text: string): string {
  let out = text.replace(/<think>[\s\S]*?(<\/think>|$)/g, '');
  const call = out.indexOf('<tool_call>');
  if (call !== -1) out = out.slice(0, call);
  return out.replace(/^\s+/, '');
}
