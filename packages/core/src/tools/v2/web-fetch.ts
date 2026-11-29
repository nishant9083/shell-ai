import { z } from 'zod';

import { AgentTool, defineTool, fail, ok } from '../tool.js';

const MAX_CHARS = 40_000;
const TIMEOUT_MS = 30_000;

type AnyNode = {
  type: string;
  data?: string;
  name?: string;
  children?: AnyNode[];
  attribs?: Record<string, string>;
};

/** Convert HTML to compact Markdown, keeping headings, links, lists and code. */
export async function htmlToMarkdown(
  html: string,
  baseUrl?: string
): Promise<{ title: string; markdown: string }> {
  // Loaded on first use: cheerio is slow to import and only needed here.
  const cheerio = await import('cheerio');
  const $ = cheerio.load(html);
  const title = $('title').first().text().trim();
  $(
    'script, style, noscript, svg, iframe, canvas, form, nav, footer, aside, [aria-hidden="true"]'
  ).remove();
  const root = $('main').first().length
    ? $('main').first()
    : $('article').first().length
      ? $('article').first()
      : $('body');

  const abs = (href: string) => {
    try {
      return baseUrl ? new URL(href, baseUrl).toString() : href;
    } catch {
      return href;
    }
  };

  const render = (node: AnyNode, inPre = false): string => {
    if (node.type === 'text')
      return inPre ? (node.data ?? '') : (node.data ?? '').replace(/\s+/g, ' ');
    if (node.type !== 'tag' && node.type !== 'root') return '';
    const kids = (node.children ?? []).map(c => render(c, inPre || node.name === 'pre')).join('');
    switch (node.name) {
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return `\n\n${'#'.repeat(Number(node.name[1]))} ${kids.trim()}\n\n`;
      case 'p':
      case 'div':
      case 'section':
      case 'header':
      case 'table':
      case 'blockquote':
        return `\n\n${kids.trim()}\n\n`;
      case 'br':
        return '\n';
      case 'li':
        return `\n- ${kids.trim()}`;
      case 'ul':
      case 'ol':
        return `\n${kids}\n`;
      case 'tr':
        return `\n${kids.trim()}`;
      case 'td':
      case 'th':
        return ` ${kids.trim()} |`;
      case 'pre':
        return `\n\n\`\`\`\n${kids.replace(/\n+$/, '')}\n\`\`\`\n\n`;
      case 'code':
        return inPre ? kids : `\`${kids}\``;
      case 'strong':
      case 'b':
        return kids.trim() ? `**${kids.trim()}**` : '';
      case 'em':
      case 'i':
        return kids.trim() ? `*${kids.trim()}*` : '';
      case 'a': {
        const href = node.attribs?.href;
        const text = kids.trim();
        if (!href || href.startsWith('#') || href.startsWith('javascript:') || !text) return kids;
        return `[${text}](${abs(href)})`;
      }
      case 'img':
        return node.attribs?.alt ? `[image: ${node.attribs.alt}]` : '';
      default:
        return kids;
    }
  };

  const markdown = root
    .toArray()
    .map(el => render(el as unknown as AnyNode))
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, markdown };
}

export function createWebFetchTool(fetchImpl: typeof fetch = fetch): AgentTool {
  return defineTool({
    name: 'web_fetch',
    kind: 'network',
    description:
      'Fetch a web page or text/JSON URL and return its content (HTML is converted to Markdown). ' +
      'Use for documentation, issues, or API references the user points you to.',
    schema: z.object({
      url: z.string().url().describe('http(s) URL to fetch'),
      max_chars: z
        .number()
        .int()
        .min(1000)
        .max(100_000)
        .optional()
        .describe(`Truncate to this many characters (default ${MAX_CHARS})`),
    }),
    async run({ url, max_chars }, ctx) {
      if (!/^https?:\/\//i.test(url)) return fail('Only http and https URLs are supported.');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      const onAbort = () => controller.abort();
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      let response: Response;
      try {
        response = await fetchImpl(url, {
          signal: controller.signal,
          redirect: 'follow',
          headers: {
            'User-Agent': 'shell-ai (terminal coding assistant)',
            Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5',
          },
        });
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        return fail(
          controller.signal.aborted
            ? `Timed out after ${TIMEOUT_MS / 1000}s fetching ${url}`
            : `Could not fetch ${url}: ${(error as Error).message}`
        );
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
      }
      if (!response.ok)
        return fail(`${url} returned HTTP ${response.status} ${response.statusText}`);
      const type = response.headers.get('content-type') ?? '';
      if (!/text|json|xml|javascript/i.test(type))
        return fail(`${url} is not a text page (content-type: ${type || 'unknown'}).`);
      const body = await response.text();
      const limit = max_chars ?? MAX_CHARS;
      let text: string;
      let title = '';
      if (/html/i.test(type)) {
        const converted = await htmlToMarkdown(body, response.url || url);
        text = converted.markdown;
        title = converted.title;
      } else {
        text = body;
      }
      const truncated = text.length > limit;
      const header = `${title ? `# ${title}\n` : ''}Source: ${response.url || url}\n\n`;
      return ok(
        `${header}${truncated ? `${text.slice(0, limit)}\n\n… [truncated at ${limit} characters]` : text}`,
        {
          url: response.url || url,
          chars: text.length,
        }
      );
    },
  });
}
