import Table from 'cli-table3';
import { Marked } from 'marked';
import { markedTerminal } from 'marked-terminal';
import stringWidth from 'string-width';

/**
 * Markdown → ANSI text for the terminal, wrapped to the given width. Results are cached
 * per (width, text) because finished messages are rendered once and never change.
 */

const renderers = new Map<number, Marked>();
const cache = new Map<string, string>();
const MAX_CACHE = 500;

function rendererFor(width: number): Marked {
  let marked = renderers.get(width);
  if (!marked) {
    marked = new Marked();
    marked.use(
      markedTerminal({
        width,
        reflowText: true,
        showSectionPrefix: false,
        tab: 2,
        emoji: false,
      }) as any
    );
    // marked-terminal returns a list item's text verbatim, so **bold**, `code` and links
    // inside tight list items showed as raw Markdown. A block text token carries its
    // inline tokens; render those, as marked's own renderer does.
    marked.use({
      renderer: {
        text(this: any, token: any) {
          if (token && typeof token === 'object' && Array.isArray(token.tokens)) {
            return this.parser.parseInline(token.tokens);
          }
          return false;
        },
        // marked-terminal sizes every column to its longest cell, so a wide table ran past
        // the terminal and each row wrapped into broken borders. Fit it to the width.
        table(this: any, token: any) {
          const cell = (c: any) =>
            String(this.parser.parseInline(c.tokens)).replace(/<br\s*\/?>/gi, '\n');
          const header: string[] = token.header.map(cell);
          const rows: string[][] = token.rows.map((r: any[]) => r.map(cell));
          return `${renderTable(header, rows, width)}\n\n`;
        },
      },
    });
    renderers.set(width, marked);
  }
  return marked;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
/** A cell's padding: one space either side. */
const PAD = 2;
/** Columns narrower than this (padding included) are unreadable; list the rows instead. */
const MIN_COLUMN = 8;
/** A long word (a path, a URL) widens its column at most this much before it is broken. */
const MAX_WORD = 16;

function visibleWidth(text: string): number {
  return stringWidth(text.replace(ANSI, ''));
}

function longestWord(text: string): number {
  return Math.max(0, ...text.split(/\s+/).map(visibleWidth));
}

/** Break words wider than `max` so the table wraps them instead of cutting them off with "…". */
function breakLongWords(text: string, max: number): string {
  return text.replace(/\S+/g, word => {
    if (visibleWidth(word) <= max) return word;
    let out = '';
    let used = 0;
    // eslint-disable-next-line no-control-regex
    for (const [part] of word.matchAll(/\x1b\[[0-9;]*m|[\s\S]/gu)) {
      const w = part.startsWith('\x1b') ? 0 : stringWidth(part);
      if (used + w > max) {
        out += '\n';
        used = 0;
      }
      out += part;
      used += w;
    }
    return out;
  });
}

/**
 * Column widths (padding included) that fit `available`, or undefined when even narrow
 * columns do not fit. Columns get their natural width when everything fits; otherwise
 * each starts at a floor (its longest word, capped) and the remaining room goes to the
 * columns that still want more, in proportion to how much more they want.
 */
export function fitColumns(columns: string[][], available: number): number[] | undefined {
  const natural = columns.map(
    cells => Math.max(...cells.flatMap(c => c.split('\n')).map(visibleWidth)) + PAD
  );
  if (natural.reduce((a, b) => a + b, 0) <= available) return natural;
  const floor = columns.map((cells, i) =>
    Math.min(
      natural[i],
      Math.max(MIN_COLUMN, Math.min(Math.max(...cells.map(longestWord)), MAX_WORD) + PAD)
    )
  );
  let spare = available - floor.reduce((a, b) => a + b, 0);
  if (spare < 0) return undefined;
  const widths = [...floor];
  const want = natural.map((n, i) => n - floor[i]);
  const totalWant = want.reduce((a, b) => a + b, 0);
  const share = spare;
  widths.forEach((_, i) => {
    const extra = Math.floor((share * want[i]) / totalWant);
    widths[i] += extra;
    spare -= extra;
  });
  // Hand out what rounding left over, one column at a time, to those still short.
  for (let i = 0; spare > 0; i = (i + 1) % widths.length) {
    if (widths[i] < natural[i]) {
      widths[i]++;
      spare--;
    }
  }
  return widths;
}

/** A Markdown table as a bordered grid no wider than `width`. */
export function renderTable(header: string[], rows: string[][], width: number): string {
  const count = Math.max(header.length, ...rows.map(r => r.length));
  const pad = (r: string[]) => Array.from({ length: count }, (_, i) => r[i] ?? '');
  const head = pad(header);
  const body = rows.map(pad);
  const borders = count + 1;
  const widths = fitColumns(
    head.map((h, i) => [h, ...body.map(r => r[i])]),
    width - borders
  );
  const options = { wordWrap: true, wrapOnWordBoundary: true };
  if (!widths) {
    // Too many columns for the width: one block per row, "Header: value" per line.
    const inner = width - 2 - PAD;
    const list = new Table({ ...options, colWidths: [width - 2] });
    for (const row of body) {
      const lines = row.map((v, i) => (head[i] ? `${head[i]}: ${v}` : v));
      list.push([breakLongWords(lines.join('\n'), inner)]);
    }
    return list.toString();
  }
  const fit = (r: string[]) => r.map((c, i) => breakLongWords(c, widths[i] - PAD));
  const table = new Table({ ...options, head: fit(head), colWidths: widths });
  for (const row of body) table.push(fit(row));
  return table.toString();
}

/** List bullet used in rendered Markdown ("-" when Unicode is off). */
let bullet = '•';

export function setListBullet(symbol: string): void {
  bullet = symbol;
  cache.clear();
}

/**
 * marked-terminal renders list items as "    * text" with deep indentation; tighten them
 * to "  • text" and pull wrapped continuation lines in to match.
 */
export function tidyLists(rendered: string): string {
  // eslint-disable-next-line no-control-regex
  const plainOf = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, '');
  const isItem = (l: string | undefined) => l !== undefined && /^ *(\* |\d+\. )/.test(plainOf(l));
  // Nested and "loose" lists come out with an indented blank line between items; drop it
  // to keep lists tight. A truly empty line separates blocks and stays.
  const lines = rendered.split('\n').filter((line, i, all) => {
    const plain = plainOf(line);
    const insideList = plain !== '' && plain.trim() === '';
    return !(insideList && isItem(all[i + 1]));
  });
  let shift = 0;
  return lines
    .map(line => {
      // eslint-disable-next-line no-control-regex
      const plain = line.replace(/\x1b\[[0-9;]*m/g, '');
      const item = plain.match(/^( *)\* /);
      if (item) {
        const depth = Math.floor(item[1].length / 4);
        const target = depth * 2;
        shift = item[1].length - target;
        const idx = line.indexOf('* ');
        return `${' '.repeat(target)}${bullet} ${line.slice(idx + 2)}`;
      }
      if (shift > 0 && plain.startsWith(' '.repeat(shift + 2)) && plain.trim()) {
        return line.slice(shift);
      }
      if (!plain.trim()) shift = 0;
      return line;
    })
    .join('\n');
}

export function renderMarkdown(text: string, width: number): string {
  const w = Math.max(20, Math.floor(width));
  const key = `${w}\u0000${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let out: string;
  try {
    out = tidyLists(String(rendererFor(w).parse(text, { async: false })).replace(/\n+$/, ''));
  } catch {
    out = text;
  }
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
  cache.set(key, out);
  return out;
}
