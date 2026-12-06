import { Marked } from 'marked';
import { markedTerminal } from 'marked-terminal';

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
      },
    });
    renderers.set(width, marked);
  }
  return marked;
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
