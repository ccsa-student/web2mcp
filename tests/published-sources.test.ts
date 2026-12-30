import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import {
  addPublished,
  parseRobots,
  parseSitemap,
  readPublished,
  readRobots,
} from '../src/server/discovery/publishedSources.js';
import { addSitemapPages, createTree } from '../src/server/growth/treeBuilder.js';
import { isDisallowed } from '../src/shared/robots.js';
import { siteBlueprintSchema } from '../src/shared/schemas.js';
import { TREE_LIMITS } from '../src/shared/siteTree.js';
import type { SiteBranch } from '../src/shared/types.js';
import { startCyclicSite, type CyclicSite } from './helpers/cyclicSite.js';

const B = 'https://x.test';
const locs = (urls: string[]) => urls.map((url) => `<url><loc>${url}</loc></url>`).join('');
const sitemap = (urls: string[]) => `<?xml version="1.0"?><urlset>${locs(urls)}</urlset>`;
const index = (urls: string[]) => `<sitemapindex>${locs(urls)}</sitemapindex>`;
const many = (prefix: string, count: number) => Array.from({ length: count }, (_, at) => `${prefix}${at}`);
const patterns = (tree: SiteBranch[]) => tree.map(({ pattern }) => pattern);

describe('robots rules', () => {
  it.each([
    ['Disallow: /a', '/a/b', true],
    ['Disallow: /a\nAllow: /a/b', '/a/b', false],
    ['Disallow: /a\nAllow: /a', '/a/b', false],
    ['Allow: /a\nDisallow: /a', '/a/b', false],
    ['Disallow: /*.pdf$', '/x.pdf', true],
    ['Disallow: /*.pdf$', '/x.pdf?v=1', false],
    ['Disallow: /a$', '/a/b', false],
    ['Disallow: /a$', '/a', true],
    ['Disallow: /*ab*b$', '/ab', false],
    ['Disallow: /*?sort=', '/list?sort=up', true],
    ['Disallow: /caf%c3%a9', '/caf%C3%A9', true],
    ['Disallow: /café', '/caf%c3%a9', true],
    ['Disallow:', '/a', false],
    ['Disallow: /a # note', '/a', true],
    ['User-agent: web2mcp\nDisallow: /b', '/a', false],
    ['Disallow: /a\nUser-agent: web2mcp\nDisallow: /b', '/a', false],
    ['Disallow: /a\n\nUser-agent: Web2MCP/1.0\nUser-agent: other\nDisallow: /b', '/b', true],
    ['Disallow: /a\nUser-agent: other\nDisallow: /b', '/b', false],
  ])('follows robots rules: %j for %s', (lines, address, expected) => {
    expect(isDisallowed(parseRobots(`User-agent: *\n${lines}`).rules, B + address)).toBe(expected);
  });

  it('matches a rule full of stars quickly', () => {
    const rules = [{ allow: false, path: `/${'*a'.repeat(50)}b` }];
    const started = performance.now();
    expect(isDisallowed(rules, `${B}/${'a'.repeat(2_000)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe('pages from sitemaps', () => {
  const home = (links: string[] = []) =>
    createTree(`${B}/`, links.map((path) => ({ url: B + path, text: path })));

  it('turns thousands of addresses into a few branches', () => {
    const tree = addSitemapPages(home(), [...many(`${B}/blog/x`, 300), ...many(`${B}/product/x`, 5_000)]);
    expect(patterns(tree)).toEqual(['/', '/product/{slug}', '/blog/{slug}']);
    expect(tree[1]).toMatchObject({ depth: 1, parentId: tree[0].id, state: 'unexplored', linkCount: 5_000 });
    expect(tree[1].samples).toHaveLength(10);
  });

  it('leaves room for links', () => {
    const pages = many(`${B}/page`, 100);
    const filled = home(many('/link', TREE_LIMITS.sitemapFill - 2));
    expect(filled).toHaveLength(44);
    expect(addSitemapPages(filled, pages)).toHaveLength(45);
    expect(addSitemapPages(home(), pages)).toHaveLength(1 + TREE_LIMITS.sitemapBranches);
    const full = home(many('/link', 70));
    expect(addSitemapPages(full, pages)).toEqual(full);

    const shops = [...many(`${B}/de/shop/x`, 50), ...many(`${B}/shop/x`, 6)];
    expect(patterns(addSitemapPages(home(), shops)).slice(1)).toEqual(['/shop/{slug}', '/de/shop/{slug}']);
  });

  it('skips pages the tree already has', () => {
    const tree = home(['/about', ...many('/tag/x', 6)]);
    expect(addSitemapPages(tree, [`${B}/`, `${B}/about`, ...many(`${B}/tag/x`, 3)])).toEqual(tree);
  });
});

describe('published files', () => {
  let web: CyclicSite;
  const options = { allowLocalhost: true };

  beforeAll(async () => {
    web = await startCyclicSite();
  });
  afterAll(() => web.close());
  beforeEach(() => {
    web.requests.clear();
    web.overrides.clear();
  });

  const publish = (path: string, html: string | Buffer, type = 'application/xml') =>
    web.overrides.set(path, { html, type });
  const own = (paths: string[]) => paths.map((path) => web.baseUrl + path);
  const read = () => readPublished(web.baseUrl, options);

  it('reads broken, zipped and nested sitemaps', async () => {
    const whole = sitemap(['https://x.test/a?b=1&amp;c=2', 'https://x.test/b', 'https://x.test/c']);
    expect(parseSitemap(Buffer.from(whole.slice(0, whole.lastIndexOf('</loc>') + 3)))).toEqual({
      isIndex: false,
      urls: ['https://x.test/a?b=1&c=2', 'https://x.test/b'],
    });
    const zipped = gzipSync(sitemap(Array.from({ length: 5_000 }, () => `${B}/${Math.random()}`)));
    const half = parseSitemap(zipped.subarray(0, zipped.length / 2)).urls;
    expect(half.length).toBeGreaterThan(100);
    expect(half.length).toBeLessThan(5_000);
    const extras = `<loc>\n<![CDATA[ ${B}/d?e=1&f=2 ]]>\n</loc><image:loc>${B}/photo</image:loc>`;
    expect(parseSitemap(Buffer.from(extras)).urls).toEqual([`${B}/d?e=1&f=2`]);

    publish('/robots.txt', `Sitemap: ${web.baseUrl}/all.xml`, 'text/plain');
    publish('/all.xml', index(own(['/products-1.xml', '/products-2.xml', '/pages-1.xml'])));
    publish('/products-1.xml', gzipSync(sitemap(own(['/p/1']))));
    publish('/products-2.xml', sitemap(own(['/p/2'])));
    publish('/pages-1.xml', sitemap(own(['/about'])));
    expect((await read())!.pages).toEqual(own(['/p/1', '/about', '/p/2']));
    expect([...web.requests.keys()].slice(0, 5)).toEqual([
      '/robots.txt',
      '/all.xml',
      '/products-1.xml',
      '/pages-1.xml',
      '/products-2.xml',
    ]);

    web.requests.clear();
    publish('/all.xml', index(own(many('/part', 20))));
    await read();
    expect([...web.requests.keys()].filter((address) => /part|all/.test(address))).toHaveLength(6);
    expect(web.total()).toBe(15);
  });

  it('spreads its sample over a large sitemap', async () => {
    publish('/sitemap.xml', sitemap(own(many('/p/x', 5_000))));
    const { pages } = (await read())!;
    expect(pages).toHaveLength(1_000);
    expect(pages.at(-1)).toBe(`${web.baseUrl}/p/x4995`);
  });

  it('drops addresses it must not use', async () => {
    publish('/robots.txt', 'User-agent: *\nDisallow: /private', 'text/plain');
    publish(
      '/sitemap.xml',
      sitemap([
        'https://other.test/a',
        'ftp://127.0.0.1/a',
        ...own(['/logout', '/a.pdf', '/100%-free', '/private/a', `/${'a'.repeat(2_000)}`, '/fine']),
      ]),
    );
    expect((await read())!.pages).toEqual(own(['/fine']));

    const seen: string[] = [];
    const secure = await readPublished(B, {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (url) => {
        seen.push(String(url));
        return new Response(String(url).endsWith('.xml') ? sitemap(['http://x.test/a']) : '');
      },
    });
    expect(secure!.pages).toEqual([`${B}/a`]);
    expect(seen.slice(0, 2)).toEqual([`${B}/robots.txt`, `${B}/sitemap.xml`]);
  });

  it('does not request a sitemap robots should avoid, unless robots.txt names it', async () => {
    publish('/robots.txt', 'User-agent: *\nDisallow: /', 'text/plain');
    await read();
    expect([...web.requests.keys()]).toEqual(['/robots.txt']);
    publish('/robots.txt', `User-agent: *\nDisallow: /\nSitemap: ${web.baseUrl}/map.xml`, 'text/plain');
    await read();
    expect(web.requests.get('/map.xml')).toBe(1);
  });

  it('ignores a sitemap that lands on another host', async () => {
    const elsewhere = web.baseUrl.replace('127.0.0.1', 'localhost');
    web.overrides.set('/sitemap.xml', { status: 302, location: `${elsewhere}/other.xml` });
    publish('/other.xml', sitemap(own(['/a'])));
    expect((await read())!.pages).toEqual([]);
  });

  it('takes a home page answer for nothing', async () => {
    const html = '<!doctype html><p>User-agent: *</p>\nUser-agent: *\nDisallow: /\n<a href="/a">A</a>';
    const page = await readPublished(B, {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => new Response(html, { headers: { 'content-type': 'text/html' } }),
    });
    expect(page).toMatchObject({ rules: [], pages: [] });
    const site = await discoverSite({ url: `${web.baseUrl}/`, allowLocalhost: true, useHeadless: false });
    expect(addPublished(site, page!, '2026-12-30T12:00:00.000Z').tree).toEqual(site.tree);
  });

  it('stops when robots.txt is unreachable', async () => {
    web.overrides.set('/robots.txt', { status: 503 });
    expect(await read()).toBeUndefined();
    expect(web.total()).toBe(1);
    web.overrides.set('/robots.txt', { status: 404, html: 'User-agent: *\nDisallow: /' });
    publish('/sitemap.xml', sitemap(own(['/a'])));
    expect(await read()).toMatchObject({ rules: [], pages: own(['/a']) });
    expect(await readRobots('http://127.0.0.1:1', options)).toBeUndefined();
  });

  it('sends no saved headers', async () => {
    const sent = new Map<string, string | null>();
    publish('/robots.txt', 'User-agent: *\nDisallow: /item', 'text/plain');
    publish('/sitemap.xml', sitemap(own(many('/product/x', 6))));
    const site = await discoverSite({
      url: `${web.baseUrl}/`,
      allowLocalhost: true,
      useHeadless: false,
      headers: { Cookie: 'sid=1' },
      readPublished: true,
      fetchImpl: (url, init) => {
        sent.set(new URL(String(url)).pathname, new Headers(init?.headers).get('cookie'));
        return fetch(url, init);
      },
    });
    expect(sent.get('/')).toBe('sid=1');
    expect(sent.get('/robots.txt')).toBeNull();
    expect(sent.get('/sitemap.xml')).toBeNull();
    expect([...sent.keys()].filter((path) => path.startsWith('/item'))).toEqual([]);
    expect(patterns(site.tree!)).toContain('/product/{slug}');
    expect(site.published).toMatchObject({ rules: [{ allow: false, path: '/item' }], sitemapPages: 6 });
    expect(siteBlueprintSchema.parse(site).published).toEqual(site.published);
  });
});
