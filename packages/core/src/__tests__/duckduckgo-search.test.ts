import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  WebSearchTool,
  duckDuckGoResultUrl,
  isDuckDuckGoBlocked,
  parseDuckDuckGoHtml,
} from '../tools/web-search.js';

// Shape of html.duckduckgo.com results: an ad, two organic results, links via /l/?uddg=.
const PAGE = `<!DOCTYPE html><html><body><div class="results">
  <div class="result results_links result--ad">
    <h2 class="result__title"><a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x.com&amp;u3=1">Sponsored thing</a></h2>
    <a class="result__snippet">Buy now</a>
  </div>
  <div class="result results_links results_links_deep web-result">
    <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Follama.com%2Fblog%2Ftool-support&amp;rut=abc">Tool support · Ollama Blog</a></h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">Ollama now supports <b>tool calling</b> with popular models.</a>
  </div>
  <div class="result results_links results_links_deep web-result">
    <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgithub.com%2Follama%2Follama%2Fblob%2Fmain%2Fdocs%2Fapi.md%3Fx%3D1%26y%3D2&amp;rut=def">ollama/docs/api.md</a></h2>
    <a class="result__snippet">API reference.</a>
  </div>
</div></body></html>`;

describe('DuckDuckGo search', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('unwraps redirect links and drops ads', () => {
    expect(duckDuckGoResultUrl('//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.com%2Fp%3Fq%3D1&amp;rut=z')).toBe(
      'https://a.com/p?q=1'
    );
    expect(duckDuckGoResultUrl('https://duckduckgo.com/y.js?ad_domain=x')).toBeUndefined();
    expect(duckDuckGoResultUrl('https://example.com/direct')).toBe('https://example.com/direct');
  });

  it('parses organic results with real URLs and snippets', async () => {
    const results = await parseDuckDuckGoHtml(PAGE, 5);
    expect(results.map(r => r.url)).toEqual([
      'https://ollama.com/blog/tool-support',
      'https://github.com/ollama/ollama/blob/main/docs/api.md?x=1&y=2',
    ]);
    expect(results[0]).toMatchObject({
      title: 'Tool support · Ollama Blog',
      snippet: 'Ollama now supports tool calling with popular models.',
      position: 1,
    });
    expect(await parseDuckDuckGoHtml(PAGE, 1)).toHaveLength(1);
  });

  it('recognises the bot check and rate limit page', () => {
    expect(isDuckDuckGoBlocked(202, '<html>anomaly-modal</html>')).toBe(true);
    expect(isDuckDuckGoBlocked(200, '<form id="challenge-form">anomaly</form>')).toBe(true);
    expect(isDuckDuckGoBlocked(200, PAGE)).toBe(false);
  });

  it('needs only a query and defaults to DuckDuckGo', () => {
    expect(WebSearchTool.parameters.required).toEqual(['query']);
    expect(WebSearchTool.validate({ query: 'x' }).ok).toBe(true);
  });

  it('reports a block as an error instead of an empty success', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('<div class="anomaly-modal"></div>', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await WebSearchTool.run({ query: 'ollama tool calling' }, {} as never);
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/DuckDuckGo did not return results \(HTTP 202/);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/^https:\/\/html\.duckduckgo\.com\/html\/\?q=ollama\+tool\+calling/);
    expect(init.headers['User-Agent']).toMatch(/^shell-ai\//);
  });

  it('returns parsed results from a normal page', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(PAGE, { status: 200 })));
    const result = await WebSearchTool.run({ query: 'ollama', engine: 'duckduckgo', numResults: 3 }, {} as never);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('https://ollama.com/blog/tool-support');
    expect(result.content).not.toContain('Sponsored');
  });
});
