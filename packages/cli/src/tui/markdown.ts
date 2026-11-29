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
    renderers.set(width, marked);
  }
  return marked;
}

export function renderMarkdown(text: string, width: number): string {
  const w = Math.max(20, Math.floor(width));
  const key = `${w}\u0000${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let out: string;
  try {
    out = String(rendererFor(w).parse(text, { async: false })).replace(/\n+$/, '');
  } catch {
    out = text;
  }
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
  cache.set(key, out);
  return out;
}
