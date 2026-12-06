import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
vi.mock('axios', () => ({ default: { get } }));

const { WikipediaSearchTool } = await import('../tools/web-search.js');

describe('wikipedia_search', () => {
  beforeEach(() => {
    get.mockReset();
  });

  it('needs only a query; the other fields have defaults', () => {
    expect(WikipediaSearchTool.parameters.required).toEqual(['query']);
    const v = WikipediaSearchTool.validate({ query: 'Alan Turing' });
    expect(v.ok).toBe(true);
  });

  it('rejects language codes that are not codes (they become part of the host name)', () => {
    expect(WikipediaSearchTool.validate({ query: 'x y', language: 'evil.com/' }).ok).toBe(false);
    expect(WikipediaSearchTool.validate({ query: 'x y', language: 'zh-yue' }).ok).toBe(true);
  });

  it('sends a descriptive User-Agent, which Wikimedia requires (403 otherwise)', async () => {
    get.mockResolvedValue({
      data: {
        query: { search: [{ title: 'Alan Turing', pageid: 1208, snippet: 'English <span>mathematician</span>' }] },
      },
    });
    const result = await WikipediaSearchTool.run({ query: 'Alan Turing' }, {} as never);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('English mathematician');
    const [url, config] = get.mock.calls[0];
    expect(url).toBe('https://en.wikipedia.org/w/api.php');
    expect(config.headers['User-Agent']).toMatch(/^shell-ai\/\S+ \(https:\/\/github\.com\//);
    expect(config.params.srlimit).toBe(5);
  });
});
