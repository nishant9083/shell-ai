import { describe, expect, it } from 'vitest';

import { bingResultUrl } from '../tools/web-search.js';

describe('bingResultUrl', () => {
  it('decodes the real URL from a Bing click-tracking link', () => {
    expect(
      bingResultUrl(
        'https://www.bing.com/ck/a?!&&p=1dd995b6f55de14c&ptn=3&ver=2&hsh=4&fclid=22f3&u=a1aHR0cHM6Ly9vbGxhbWEuY29tLw&ntb=1'
      )
    ).toBe('https://ollama.com/');
  });

  it('keeps query strings and non-ASCII characters of the target', () => {
    const target = 'https://example.com/wiki/Zürich?a=1&b=two';
    const u = 'a1' + Buffer.from(target, 'utf8').toString('base64url');
    expect(bingResultUrl(`https://www.bing.com/ck/a?!&&p=x&u=${u}&ntb=1`)).toBe(target);
  });

  it('returns links that are not wrapped, or cannot be decoded, unchanged', () => {
    expect(bingResultUrl('https://ollama.com/blog')).toBe('https://ollama.com/blog');
    expect(bingResultUrl('https://www.bing.com/ck/a?!&&p=x&ntb=1')).toBe('https://www.bing.com/ck/a?!&&p=x&ntb=1');
    const notUrl = 'a1' + Buffer.from('javascript:alert(1)').toString('base64url');
    expect(bingResultUrl(`https://www.bing.com/ck/a?u=${notUrl}`)).toBe(`https://www.bing.com/ck/a?u=${notUrl}`);
    expect(bingResultUrl('/relative')).toBe('/relative');
  });
});
