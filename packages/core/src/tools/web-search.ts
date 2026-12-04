import { z } from 'zod';

import { defineEnvelopeTool } from './tool.js';

/** axios and cheerio are only needed for web search; load them on first use to keep startup fast. */
async function httpGet(url: string, config?: Record<string, unknown>) {
  const { default: axios } = await import('axios');
  return axios.get(url, config);
}

async function cheerioLoad(html: string) {
  const { load } = await import('cheerio');
  return load(html);
}
// Search result interface
export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  position: number;
  source: string;
  date?: string;
  type?: 'web' | 'news' | 'image' | 'video';
}

// Web search result interface (includes page metadata)
export interface WebSearchResponse {
  query: string;
  results: SearchResult[];
  totalResults: number;
  searchTime: number; // in milliseconds
  nextPage?: string;
  relatedQueries?: string[];
  error?: string;
}

export const WebSearchTool = defineEnvelopeTool({
  kind: 'network',
  name: 'web_search',
  description: 'Search the web. Returns titles, URLs and snippets; use web_fetch to read a result.',
  schema: z.object({
    query: z.string().min(1).describe('The search query'),
    numResults: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(5)
      .describe('Number of results (default 5)'),
    safeSearch: z.boolean().default(true).describe('Enable safe search filtering'),
    timeRange: z
      .enum(['any', 'day', 'week', 'month', 'year'])
      .default('any')
      .describe('Time range for results'),
    region: z
      .string()
      .default('us')
      .describe('Region/country code for localized results (e.g., "us", "uk", "de")'),
    type: z
      .enum(['web', 'news', 'image', 'video'])
      .default('web')
      .describe('Type of search results to return'),
    site: z
      .string()
      .optional()
      .describe('Limit search to one website domain (e.g., "example.com")'),
    fetchFullContent: z
      .boolean()
      .default(false)
      .describe('Fetch and include full content of the first result'),
  }),
  func: async (params: Record<string, unknown>) => {
    const {
      query,
      numResults = 5,
      safeSearch = true,
      timeRange = 'any',
      region = 'us',
      type = 'web',
      site,
      fetchFullContent = false,
    } = params;

    if (typeof query !== 'string' || query.trim() === '') {
      return {
        success: false,
        data: undefined,
        error: 'Query parameter must be a non-empty string',
      };
    }

    const q = query;
    const n = numResults as number;
    const s = site as string | undefined;
    // Tried in order; the next engine is used when one fails or finds nothing.
    const engines: Array<[string, () => Promise<WebSearchResponse>]> = [
      [
        'DuckDuckGo',
        () => searchDuckDuckGo(q, n, safeSearch as boolean, region as string, type as string, s),
      ],
      [
        'Bing',
        () =>
          searchBing(
            q,
            n,
            safeSearch as boolean,
            timeRange as string,
            region as string,
            type as string,
            s
          ),
      ],
      [
        'Google',
        () =>
          searchGoogle(
            q,
            n,
            safeSearch as boolean,
            timeRange as string,
            region as string,
            type as string,
            s
          ),
      ],
    ];

    const startTime = Date.now();
    const failures: string[] = [];
    let searchResults: WebSearchResponse | undefined;
    for (const [name, search] of engines) {
      try {
        const response = await search();
        if (response.results.length > 0) {
          searchResults = response;
          break;
        }
        failures.push(`${name}: no results`);
      } catch (error) {
        failures.push(`${name}: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }

    if (!searchResults) {
      return {
        success: false,
        data: undefined,
        error: `Web search found nothing for "${q}". ${failures.join('; ')}. Try a different query, or try again in a minute if a search engine is rate limiting.`,
      };
    }

    searchResults.searchTime = Date.now() - startTime;

    // Fetch full content of the first result if requested
    if (fetchFullContent) {
      try {
        const firstResult = searchResults.results[0];
        const fullContent = await fetchPageContent(firstResult.url);

        return {
          success: true,
          data: {
            ...searchResults,
            fullContent: {
              url: firstResult.url,
              title: firstResult.title,
              content: fullContent,
            },
          },
        };
      } catch (error) {
        // If fetching full content fails, return just the search results
        return {
          success: true,
          data: searchResults,
          error: `Failed to fetch full content: ${error instanceof Error ? error.message : 'Unknown error'}`,
        };
      }
    }

    return { success: true, data: searchResults };
  },
});

/**
 * One User-Agent for every request these tools make. Search engines answer it
 * (DuckDuckGo serves its bot check to outdated browser strings), and Wikimedia requires
 * a descriptive one: https://meta.wikimedia.org/wiki/User-Agent_policy
 */
const USER_AGENT =
  'shell-ai/2.0 (https://github.com/nishant9083/shell-ai; terminal coding assistant)';

async function searchGoogle(
  query: string,
  numResults: number,
  safeSearch: boolean,
  timeRange: string,
  region: string,
  type: string,
  site?: string
): Promise<WebSearchResponse> {
  let searchUrl = 'https://www.google.com/search?q=';

  // Construct search query with site parameter if provided
  let searchQuery = query;
  if (site) {
    searchQuery = `${searchQuery} site:${site}`;
  }

  searchUrl += encodeURIComponent(searchQuery);

  // Add parameters
  searchUrl += `&num=${Math.min(numResults, 100)}`;
  searchUrl += `&hl=${region}`;

  if (safeSearch) {
    searchUrl += '&safe=active';
  }

  // Add time range parameter
  if (timeRange !== 'any') {
    const timeParams: Record<string, string> = {
      day: 'd',
      week: 'w',
      month: 'm',
      year: 'y',
    };
    if (timeParams[timeRange]) {
      searchUrl += `&tbs=qdr:${timeParams[timeRange]}`;
    }
  }

  // Add result type parameter
  if (type !== 'web') {
    const typeParams: Record<string, string> = {
      news: 'nws',
      image: 'isch',
      video: 'vid',
    };
    if (typeParams[type]) {
      searchUrl += `&tbm=${typeParams[type]}`;
    }
  }

  try {
    const response = await httpGet(searchUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout: 10000,
    });

    const $ = await cheerioLoad(response.data);
    const results: SearchResult[] = [];

    // Parse search results - this is prone to breaking if Google changes their HTML structure
    $('#search .g').each((index, element) => {
      if (index >= numResults) return;

      const titleElement = $(element).find('h3');
      const linkElement = $(element).find('a');
      const snippetElement = $(element).find('.VwiC3b');

      const title = titleElement.text().trim();
      const url = $(linkElement).attr('href') || '';
      const snippet = snippetElement.text().trim();

      if (title && url.startsWith('http')) {
        results.push({
          title,
          url,
          snippet,
          position: index + 1,
          source: 'google',
          type: type as 'web' | 'news' | 'image' | 'video',
        });
      }
    });

    // Extract related queries
    const relatedQueries: string[] = [];
    $('.related-question-pair').each((_, element) => {
      relatedQueries.push($(element).text().trim());
    });

    return {
      query,
      results,
      totalResults: results.length,
      searchTime: 0, // This will be set later
      relatedQueries: relatedQueries.length > 0 ? relatedQueries : undefined,
    };
  } catch (error) {
    throw new Error(
      `Google search failed: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

/** Result links go through DuckDuckGo's redirect (//duckduckgo.com/l/?uddg=<url>); unwrap them. */
export function duckDuckGoResultUrl(href: string): string | undefined {
  const raw = href.replace(/&amp;/g, '&');
  try {
    const url = new URL(raw, 'https://duckduckgo.com');
    const target = url.searchParams.get('uddg');
    if (target) return target;
    // Ads link to duckduckgo.com/y.js; anything else on duckduckgo.com is not a result.
    if (url.hostname.endsWith('duckduckgo.com')) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/** True when DuckDuckGo served its bot check or rate-limit page instead of results. */
export function isDuckDuckGoBlocked(status: number, html: string): boolean {
  return (
    status !== 200 || (/anomaly|challenge/i.test(html.slice(0, 5000)) && !/result__a/.test(html))
  );
}

export async function parseDuckDuckGoHtml(html: string, numResults: number, type = 'web') {
  const $ = await cheerioLoad(html);
  const results: SearchResult[] = [];
  $('.result').each((_, element) => {
    if (results.length >= numResults) return false; // stop iterating
    const el = $(element);
    if (el.hasClass('result--ad')) return true;
    const link = el.find('a.result__a').first();
    const title = link.text().trim();
    const url = duckDuckGoResultUrl(link.attr('href') ?? '');
    if (!title || !url) return true;
    results.push({
      title,
      url,
      snippet: el.find('.result__snippet').text().trim(),
      position: results.length + 1,
      source: 'duckduckgo',
      type: type as SearchResult['type'],
    });
    return true;
  });
  return results;
}

async function searchDuckDuckGo(
  query: string,
  numResults: number,
  safeSearch: boolean,
  region: string,
  type: string,
  site?: string
): Promise<WebSearchResponse> {
  const q = site ? `${query} site:${site}` : query;
  const params = new URLSearchParams({ q, kp: safeSearch ? '1' : '-2' });
  // kl takes region-language pairs such as "us-en" or "de-de"; a bare "us" is ignored.
  if (/^[a-z]{2}-[a-z]{2}$/i.test(region)) params.set('kl', region.toLowerCase());

  // DuckDuckGo still rate limits bursts, answering with its bot check page (HTTP 202).
  const response = await httpGet(`https://html.duckduckgo.com/html/?${params}`, {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9' },
    timeout: 10000,
    responseType: 'text',
    validateStatus: () => true,
  });
  const html = String(response.data);
  if (isDuckDuckGoBlocked(response.status, html)) {
    throw new Error(
      `DuckDuckGo did not return results (HTTP ${response.status}; it is probably rate limiting)`
    );
  }
  const results = await parseDuckDuckGoHtml(html, numResults, type);
  return { query, results, totalResults: results.length, searchTime: 0 };
}

/**
 * Bing wraps result links in a click-tracking redirect:
 * https://www.bing.com/ck/a?!&&p=…&u=a1<base64url of the real URL>&ntb=1
 * Return the real URL; links that are not wrapped (or cannot be decoded) are returned as-is.
 */
export function bingResultUrl(href: string): string {
  try {
    const url = new URL(href);
    if (!/(^|\.)bing\.com$/.test(url.hostname) || !url.pathname.startsWith('/ck/')) return href;
    const u = url.searchParams.get('u');
    if (!u || !u.startsWith('a1')) return href;
    const decoded = Buffer.from(u.slice(2), 'base64url').toString('utf8');
    return /^https?:\/\//.test(decoded) ? decoded : href;
  } catch {
    return href;
  }
}

async function searchBing(
  query: string,
  numResults: number,
  safeSearch: boolean,
  timeRange: string,
  region: string,
  type: string,
  site?: string
): Promise<WebSearchResponse> {
  let searchUrl = 'https://www.bing.com/search?q=';

  // Construct search query with site parameter if provided
  let searchQuery = query;
  if (site) {
    searchQuery = `${searchQuery} site:${site}`;
  }

  searchUrl += encodeURIComponent(searchQuery);

  // Add parameters
  searchUrl += `&count=${Math.min(numResults, 50)}`;
  searchUrl += `&cc=${region}`;

  if (safeSearch) {
    searchUrl += '&safeSearch=strict';
  } else {
    searchUrl += '&safeSearch=off';
  }

  // Add time range parameter
  if (timeRange !== 'any') {
    const timeParams: Record<string, string> = {
      day: 'd',
      week: 'w',
      month: 'm',
      year: 'y',
    };
    if (timeParams[timeRange]) {
      searchUrl += `&filters=ex1:"ez${timeParams[timeRange]}"`;
    }
  }

  try {
    const response = await httpGet(searchUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout: 10000,
    });

    const $ = await cheerioLoad(response.data);
    const results: SearchResult[] = [];

    // Parse search results
    $('.b_algo').each((index, element) => {
      if (index >= numResults) return;

      const titleElement = $(element).find('h2');
      // const linkElement = $(element).find('cite');
      const snippetElement = $(element).find('.b_caption p');

      const title = titleElement.text().trim();
      const url = bingResultUrl(titleElement.find('a').attr('href') || '');
      // const displayUrl = linkElement.text().trim();
      const snippet = snippetElement.text().trim();

      if (title && url.startsWith('http')) {
        results.push({
          title,
          url,
          snippet,
          position: index + 1,
          source: 'bing',
          type: type as 'web' | 'news' | 'image' | 'video',
        });
      }
    });

    // Extract related queries
    const relatedQueries: string[] = [];
    $('.b_rs li').each((_, element) => {
      relatedQueries.push($(element).text().trim());
    });

    return {
      query,
      results,
      totalResults: results.length,
      searchTime: 0, // This will be set later
      relatedQueries: relatedQueries.length > 0 ? relatedQueries : undefined,
    };
  } catch (error) {
    throw new Error(
      `Bing search failed: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

async function fetchPageContent(url: string): Promise<string> {
  try {
    const response = await httpGet(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout: 10000,
      maxRedirects: 5,
    });

    const $ = await cheerioLoad(response.data);

    // Remove script tags, style tags, and other non-content elements
    $('script, style, iframe, nav, footer, header, aside, .ads, .banner, .cookie-notice').remove();

    // Extract text from main content areas
    let content = '';

    // Try to find the main content element
    const mainSelectors = ['main', 'article', '.content', '.main-content', '#content', '#main'];
    let mainContent = '';

    for (const selector of mainSelectors) {
      if ($(selector).length) {
        mainContent = $(selector).text().trim();
        break;
      }
    }

    // If we found main content, use that, otherwise use body
    if (mainContent) {
      content = mainContent;
    } else {
      content = $('body').text().trim();
    }

    // Clean up the content
    content = content.replace(/\s+/g, ' ').replace(/\n+/g, '\n').trim();

    return content;
  } catch (error) {
    throw new Error(
      `Failed to fetch page content: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

/** Wikimedia refuses requests (HTTP 403) without a descriptive User-Agent (see USER_AGENT). */
const WIKIMEDIA_HEADERS = {
  'User-Agent': USER_AGENT,
  Accept: 'application/json',
};

export const WikipediaSearchTool = defineEnvelopeTool({
  kind: 'network',
  name: 'wikipedia_search',
  description: 'Search Wikipedia for information about a topic',
  schema: z.object({
    query: z.string().min(2).max(300).describe('The search query or topic'),
    language: z
      .string()
      .regex(/^[a-z]{2,3}(-[a-z]+)?$/, 'a Wikipedia language code such as "en" or "zh-yue"')
      .default('en')
      .describe('Wikipedia language code (e.g., "en", "es", "fr"). Default "en".'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(5)
      .describe('Maximum number of results (default 5)'),
    fetchFullArticle: z
      .boolean()
      .default(false)
      .describe('Also fetch the introduction of the first matching article'),
  }),

  func: async (params: Record<string, unknown>) => {
    const { query, language = 'en', limit = 5, fetchFullArticle = false } = params;

    if (typeof query !== 'string' || query.trim() === '') {
      return {
        success: false,
        data: undefined,
        error: 'Query parameter must be a non-empty string',
      };
    }

    try {
      const searchUrl = `https://${language}.wikipedia.org/w/api.php`;

      // First, search for matching articles
      const searchResponse = await httpGet(searchUrl, {
        headers: WIKIMEDIA_HEADERS,
        params: {
          action: 'query',
          list: 'search',
          srsearch: query,
          format: 'json',
          srlimit: limit,
          srinfo: 'suggestion',
          srprop: 'snippet|titlesnippet|sectiontitle',
        },
        timeout: 10000,
      });

      const searchData = searchResponse.data;
      const searchResults = searchData?.query?.search || [];

      if (searchResults.length === 0) {
        return {
          success: true,
          data: {
            query,
            results: [],
            suggestion: searchData.query?.searchinfo?.suggestion || null,
          },
        };
      }

      const results = searchResults.map((result: any) => ({
        title: result.title,
        snippet: cleanWikipediaSnippet(result.snippet),
        pageId: result.pageid,
      }));

      const response: Record<string, any> = {
        query,
        results,
        suggestion: searchData.query?.searchinfo?.suggestion || null,
      };

      // If requested, fetch the full content of the first article
      if (fetchFullArticle && results.length > 0) {
        try {
          const pageId = results[0].pageId;

          const contentResponse = await httpGet(searchUrl, {
            headers: WIKIMEDIA_HEADERS,
            params: {
              action: 'query',
              prop: 'extracts|info|categories',
              exintro: 1,
              explaintext: 1,
              pageids: pageId,
              inprop: 'url',
              format: 'json',
            },
            timeout: 10000,
          });

          const page = contentResponse.data.query.pages[pageId];

          if (page) {
            response.fullArticle = {
              title: page.title,
              extract: page.extract,
              url: page.fullurl,
              categories:
                page.categories?.map((cat: any) => cat.title.replace('Category:', '')) || [],
            };
          }
        } catch (error) {
          response.fullArticleError = `Failed to fetch article content: ${error instanceof Error ? error.message : 'Unknown error'}`;
        }
      }

      return { success: true, data: response };
    } catch (error) {
      return {
        success: false,
        data: undefined,
        error: `Wikipedia search failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  },
});
function cleanWikipediaSnippet(snippet: string): string {
  // Remove HTML tags
  return snippet
    .replace(/<\/?[^>]+(>|$)/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}
