import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import {
  buildPatternTemplate,
  canonicalUrl,
  collectPageLinks,
  groupLinks,
  isActionLink,
  isPagerLink,
  matchesPattern,
  paramsForSample,
  patternOf,
} from '../src/server/growth/linkPatterns.js';
import { buildToolRequestUrl } from '../src/server/healing/toolUrlBuilder.js';
import type { ToolSpec } from '../src/shared/types.js';

const B = 'https://x.test';

describe('link patterns', () => {
  it('gives one address to every alias of a page', () => {
    for (const alias of ['/a/', '/a#top', '/a?utm_source=m', '/a/index.html', '//a']) {
      expect(canonicalUrl(B + alias)).toBe(`${B}/a`);
    }
    expect(canonicalUrl(`${B}/s?b=2&a=1`)).toBe(canonicalUrl(`${B}/s?a=1&b=2`));
    expect(canonicalUrl(`${B}/caf%c3%a9`)).toBe(canonicalUrl(`${B}/caf%C3%A9`));
    expect(canonicalUrl(`${B}/index.php?fbclid=1&gclid=2&ref=3`)).toBe(`${B}/`);
  });

  it('ignores page numbers when naming a pattern', () => {
    expect(patternOf(`${B}/page/2/`)).toBe('/');
    expect(patternOf(`${B}/?p=2`)).toBe('/');
    expect(patternOf(`${B}/tag/love/page/1/`)).toBe('/tag/love');
    expect(patternOf(`${B}/books/page-3.html`)).toBe('/books');
    expect(patternOf(`${B}/index.php?page=about`)).toBe('/?page');
  });

  it('collapses five or more siblings and any numeric id', () => {
    const tags = ['a', 'b', 'c', 'd', 'e'].map((t) => `${B}/tag/${t}`);
    expect([...groupLinks(tags).keys()]).toEqual(['/tag/{slug}']);
    expect([...groupLinks(tags.slice(0, 4)).keys()]).toHaveLength(4);
    expect([...groupLinks([`${B}/cal/2026/12`]).keys()]).toEqual(['/cal/{slug}/{slug2}']);
    expect([...groupLinks(['news', 'ask', 'show', 'jobs', 'best'].map((s) => `${B}/${s}`)).keys()]).toHaveLength(5);
    expect(patternOf(`${B}/u/123e4567-e89b-12d3-a456-42661417400f`)).toBe('/u/{slug}');
    expect(patternOf(`${B}/b/book_12.html`)).toBe('/b/{slug}.html');
  });

  it('counts siblings under the same parent only', () => {
    const five = ['a', 'b', 'c', 'd', 'e'];
    const docs = [...five.map((g) => `${B}/docs/guides/${g}`), `${B}/docs/api/x`];
    expect([...groupLinks(docs).keys()]).toEqual(['/docs/guides/{slug}', '/docs/api/x']);
    const shop = five.flatMap((brand) => five.map((item) => `${B}/shop/${brand}/${brand}-${item}`));
    expect([...groupLinks(shop).keys()]).toEqual(['/shop/{slug}/{slug2}']);
  });

  it('lists samples without a page number first', () => {
    const paged = [`${B}/tag/x/page/2/`, `${B}/tag/a?page=2`, `${B}/tag/z/page-3.html`];
    const plain = ['y', 'b', 'c'].map((t) => `${B}/tag/${t}/`);
    expect(groupLinks([...paged, ...plain]).get('/tag/{slug}')).toEqual([...plain, ...paged]);
  });

  it('matches known patterns but not other file types', () => {
    expect(matchesPattern('/catalogue/{slug}', `${B}/catalogue/book_1/index.html`)).toBe(true);
    expect(matchesPattern('/catalogue/{slug}', `${B}/catalogue/about.html`)).toBe(false);
    expect(matchesPattern('/catalogue/{slug}.html', `${B}/catalogue/about.html`)).toBe(true);
    expect(matchesPattern('/item?id', `${B}/item?id=9`)).toBe(true);
    expect(matchesPattern('/item?id', `${B}/item`)).toBe(false);
  });

  it('recognises links that act, but not articles about acting', () => {
    for (const p of ['/vote?id=1', '/logout.php', '/log-out', '/account/delete', '/delete-account', '/x?action=delete', '/cart']) {
      expect(isActionLink(B + p)).toBe(true);
    }
    expect(isActionLink(`${B}/how-to-delete-files`)).toBe(false);
  });

  it('recognises acting words that start a longer name', () => {
    for (const p of ['/?add-to-cart=5', '/shop/add-to-cart/5', '/x?action=delete_post', '/upvote?id=1', '/downvote/2', '/logout.do']) {
      expect(isActionLink(B + p)).toBe(true);
    }
    expect(isActionLink(`${B}/search?q=voter+turnout`)).toBe(false);
  });

  it('reads only page extensions as file types', () => {
    const users = ['john.doe', 'jane.roe', 'a.b', 'c.d', 'e.f'].map((u) => `${B}/u/${u}`);
    expect([...groupLinks(users).keys()]).toEqual(['/u/{slug}']);
    expect(matchesPattern('/u/{slug}', `${B}/u/john.smith`)).toBe(true);
    for (const extension of ['html', 'htm', 'xhtml', 'php', 'asp', 'aspx', 'jsp', 'jspx', 'cfm', 'cgi']) {
      expect(patternOf(`${B}/p/7.${extension}`)).toBe(`/p/{slug}.${extension}`);
    }
  });

  it('recognises pager links', () => {
    for (const text of ['Next', 'Next →', '« previous', 'More', '2', '›']) {
      expect(isPagerLink({ url: B, text })).toBe(true);
    }
    for (const text of ['', 'More about us', 'news']) {
      expect(isPagerLink({ url: B, text })).toBe(false);
    }
  });

  it('collects each same-site page once', () => {
    const $ = cheerio.load(
      '<a href="a/">A</a><a href="/a#x">again</a><a href="https://other.test/b">B</a>' +
        '<a href="mailto:m@x.test">M</a><a href="/logo.png">L</a><a href="/c" rel="next nofollow">C</a>',
    );
    expect(collectPageLinks($, `${B}/`)).toEqual([
      { url: `${B}/a/`, text: 'A' },
      { url: `${B}/c`, text: 'next' },
    ]);
  });

  it('builds templates that keep the original address form', () => {
    const t = buildPatternTemplate('/cat/{slug}', `${B}/cat/travel_2/index.html`);
    expect(t.urlTemplate).toBe(`${B}/cat/{slug}/index.html`);
    expect(t.params).toMatchObject([{ name: 'slug', in: 'path', required: true, defaultValue: 'travel_2' }]);
    const q = buildPatternTemplate('/item?id', `${B}/item?id=9`);
    expect(q.params).toMatchObject([{ name: 'id', in: 'query', queryParamName: 'id', defaultValue: '9' }]);
  });

  it('builds templates that the request builder can fill', () => {
    const sample = `${B}/cat/book_1.html?id=9`;
    const tool = buildPatternTemplate('/cat/{slug}.html?id', sample) as ToolSpec;
    expect(buildToolRequestUrl(tool)).toBe(sample);
    expect(buildToolRequestUrl(tool, { slug: 'two words', id: '7' })).toBe(`${B}/cat/two%20words.html?id=7`);
  });

  it('survives malformed escapes and does not double-encode', () => {
    const $ = cheerio.load('<a href="/tag/%E0%A4%A">bad</a><a href="/tag/caf%C3%A9">ok</a>');
    const links = collectPageLinks($, B);
    expect(links.map((l) => l.text)).toEqual(['ok']);
    expect(paramsForSample('/tag/{slug}', links[0].url)).toEqual({ slug: 'café' });
  });
});
