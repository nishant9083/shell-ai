/**
 * Small line diff for display (unified hunks). Common prefix and suffix are trimmed
 * first, and an LCS is computed on the changed middle; very large changes fall back to
 * "all removed, all added", which is still readable.
 */

export type DiffLine = {
  type: 'add' | 'del' | 'ctx';
  text: string;
  oldNo?: number;
  newNo?: number;
};

export interface DiffHunk {
  lines: DiffLine[];
}

export interface DiffResult {
  hunks: DiffHunk[];
  added: number;
  removed: number;
}

const MAX_LCS_CELLS = 4_000_000;

function lcsDiff(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...a.map(text => ({ type: 'del' as const, text })),
      ...b.map(text => ({ type: 'add' as const, text })),
    ];
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'ctx', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i++] });
    } else {
      out.push({ type: 'add', text: b[j++] });
    }
  }
  while (i < n) out.push({ type: 'del', text: a[i++] });
  while (j < m) out.push({ type: 'add', text: b[j++] });
  return out;
}

export function diffLines(before: string, after: string, context = 3): DiffResult {
  // A final newline is not a line of its own.
  const toLines = (text: string) => {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  };
  const a = toLines(before);
  const b = toLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const middle = lcsDiff(a.slice(start, endA), b.slice(start, endB));
  const all: DiffLine[] = [
    ...a.slice(0, start).map(text => ({ type: 'ctx' as const, text })),
    ...middle,
    ...a.slice(endA).map(text => ({ type: 'ctx' as const, text })),
  ];

  // Number the lines.
  let oldNo = 1;
  let newNo = 1;
  for (const line of all) {
    if (line.type !== 'add') line.oldNo = oldNo++;
    if (line.type !== 'del') line.newNo = newNo++;
  }

  // Group changes with surrounding context into hunks.
  const hunks: DiffHunk[] = [];
  let current: DiffLine[] | null = null;
  let lastChange = -Infinity;
  all.forEach((line, idx) => {
    if (line.type === 'ctx') return;
    const from = Math.max(0, idx - context);
    if (!current || from > lastChange + context + 1) {
      if (current) hunks.push({ lines: current });
      current = all.slice(from, idx);
    } else {
      current.push(...all.slice(lastChange + 1, idx));
    }
    current.push(line);
    lastChange = idx;
  });
  if (current) {
    (current as DiffLine[]).push(...all.slice(lastChange + 1, lastChange + 1 + context));
    hunks.push({ lines: current });
  }

  return {
    hunks,
    added: all.filter(l => l.type === 'add').length,
    removed: all.filter(l => l.type === 'del').length,
  };
}
