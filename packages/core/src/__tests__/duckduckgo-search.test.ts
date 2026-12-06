import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
vi.mock('axios', () => ({ default: { get } }));

const { WebSearchTool, duckDuckGoResultUrl, isDuckDuckGoBlocked, parseDuckDuckGoHtml } = await import(
  '../tools/web-search.js'
);

// One Bing result, its link wrapped in the click-tracking redirect.
const BING_PAGE = `<html><body><ol id="b_results"><li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&&p=1&u=a1aHR0cHM6Ly9vbGxhbWEuY29tLw&ntb=1">Ollama</a></h2><div class="b_caption"><p>Run models locally.</p></div></li></ol></body></html>`;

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
  beforeEach(() => {
    get.mockReset();
  });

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

  it('needs only a query; there is no engine argument', () => {
    expect(WebSearchTool.parameters.required).toEqual(['query']);
    expect(WebSearchTool.parameters.properties).not.toHaveProperty('engine');
    expect(WebSearchTool.validate({ query: 'x' }).ok).toBe(true);
  });

  it('uses DuckDuckGo first, with the shared User-Agent', async () => {
    get.mockResolvedValue({ status: 200, data: PAGE });
    const result = await WebSearchTool.run({ query: 'ollama tool calling', numResults: 3 }, {} as never);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('https://ollama.com/blog/tool-support');
    expect(result.content).not.toContain('Sponsored');
    expect(get).toHaveBeenCalledTimes(1);
    const [url, config] = get.mock.calls[0];
    expect(url).toMatch(/^https:\/\/html\.duckduckgo\.com\/html\/\?q=ollama\+tool\+calling/);
    expect(config.headers['User-Agent']).toMatch(/^shell-ai\/\S+ \(https:\/\/github\.com\//);
  });

  it('falls back to Bing when DuckDuckGo is rate limiting', async () => {
    get.mockImplementation(async (url: string) =>
      url.includes('duckduckgo')
        ? { status: 202, data: '<div class="anomaly-modal"></div>' }
        : { status: 200, data: BING_PAGE }
    );
    const result = await WebSearchTool.run({ query: 'ollama' }, {} as never);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('https://ollama.com/');
    expect(result.content).toContain('"source": "bing"');
    expect(get.mock.calls.map(([u]) => new URL(u).hostname)).toEqual(['html.duckduckgo.com', 'www.bing.com']);
    for (const [, config] of get.mock.calls) expect(config.headers['User-Agent']).toMatch(/^shell-ai\//);
  });

  it('tries Google last and explains every failure when all engines fail', async () => {
    get.mockImplementation(async (url: string) => {
      if (url.includes('duckduckgo')) return { status: 202, data: '<div class="anomaly-modal"></div>' };
      if (url.includes('bing')) throw new Error('timeout of 10000ms exceeded');
      return { status: 200, data: '<html><noscript>enable JavaScript</noscript></html>' };
    });
    const result = await WebSearchTool.run({ query: 'ollama' }, {} as never);
    expect(result.ok).toBe(false);
    expect(result.content).toContain('Web search found nothing for "ollama"');
    expect(result.content).toContain('DuckDuckGo: DuckDuckGo did not return results (HTTP 202');
    expect(result.content).toContain('Bing: Bing search failed: timeout of 10000ms exceeded');
    expect(result.content).toContain('Google: no results');
    expect(get.mock.calls.map(([u]) => new URL(u).hostname)).toEqual([
      'html.duckduckgo.com',
      'www.bing.com',
      'www.google.com',
    ]);
  });
});
