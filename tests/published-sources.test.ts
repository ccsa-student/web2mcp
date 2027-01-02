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
import { enforcedRules } from '../src/server/growth/robotsPolicy.js';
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

async function quickly<T>(job: () => T | Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const result = await job();
  expect(performance.now() - startedAt).toBeLessThan(5_000);
  return result;
}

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
    ['Disallow: /private', '/%70rivate/a', true],
    ['Disallow: /%7Eme', '/~me', true],
    ['Disallow: /a%2Fb', '/a/b', false],
    ['Disallow: /a%2fb', '/a%2Fb', true],
    ['Disallow:', '/a', false],
    ['Disallow: /a # note', '/a', true],
    ['User-agent: unlatch\nDisallow: /b', '/a', false],
    ['Disallow: /a\nUser-agent: unlatch\nDisallow: /b', '/a', false],
    ['Disallow: /a\n\nUser-agent: Unlatch/1.0\nUser-agent: other\nDisallow: /b', '/b', true],
    ['Disallow: /a\nUser-agent: other\nDisallow: /b', '/b', false],
  ])('follows robots rules: %j for %s', (lines, address, expected) => {
    expect(isDisallowed(parseRobots(`User-agent: *\n${lines}`).rules, B + address)).toBe(expected);
  });

  it('matches a rule full of stars quickly', () => {
    const rules = [{ allow: false, path: `/${'*a'.repeat(50)}b` }];
    const started = performance.now();
    expect(isDisallowed(rules, `${B}/${'a'.repeat(2_000)}`)).toBe(false);
    expect(isDisallowed(rules, `${B}/${'a'.repeat(2_000)}b`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('reads 48,000 repeated lines quickly', async () => {
    const lines = 'user-agent:*\n'.repeat(24_000) + 'allow:/\n'.repeat(24_000);
    expect((await quickly(() => parseRobots(lines))).rules).toEqual([{ allow: true, path: '/' }]);
  });

  it('shortens rules with many stars towards closed', () => {
    const stars = '/*a'.repeat(11);
    expect(parseRobots(`User-agent: *\nAllow: ${stars}\nDisallow: ${stars}$`).rules).toEqual([
      { allow: false, path: '/*a'.repeat(10) + '/' },
    ]);
    expect(parseRobots(`User-agent: *\nAllow: /${'a'.repeat(500)}\nDisallow: /${'b'.repeat(500)}$`).rules).toEqual([
      { allow: false, path: `/${'b'.repeat(499)}` },
    ]);
  });

  it('closes a site to robots when its rules are cut off, but notes only the rules it kept', () => {
    const robotsWith = (count: number) =>
      parseRobots(`User-agent: *\nAllow: /\n${many('Disallow: /x', count).join('\n')}`);
    const cut = parseRobots('User-agent: *\nDisallow: /b\nDisallow: /', true);
    expect(isDisallowed(enforcedRules(robotsWith(999)), `${B}/a`)).toBe(false);
    for (const robots of [robotsWith(1_000), cut]) {
      expect(isDisallowed(enforcedRules(robots), `${B}/a`)).toBe(true);
      expect(isDisallowed(robots.rules, `${B}/a`)).toBe(false);
    }
    expect(robotsWith(5_000).rules).toHaveLength(1_000);
    expect(cut.rules).toEqual([{ allow: false, path: '/b' }]);
    expect(enforcedRules(parseRobots('<html>', true))).toEqual([]);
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

  it('ranks thousands of different kinds of pages quickly', async () => {
    const words = Array.from({ length: 6_000 }, (_, at) => at.toString(26).replace(/\d/g, (digit) => 'qrstuvwxyz'[+digit]));
    const known = home(words.slice(0, 40).map((word) => `/${word}/{slug}/{id}`));
    const urls = words.map((word) => `${B}/${word}/${'a/'.repeat(25)}x`);
    expect((await quickly(() => addSitemapPages(known, urls))).length).toBeGreaterThan(known.length);
  });

  it('skips pages the tree already has', () => {
    const tree = home(['/about', ...many('/tag/x', 6)]);
    expect(addSitemapPages(tree, [`${B}/`, `${B}/about`, ...many(`${B}/tag/x`, 3)])).toEqual(tree);
  });
});

describe('published files', () => {
  let web: CyclicSite;
  const options = { allowLocalhost: true, respectRobots: true };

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
        ...own(['/logout', '/buy/3', '/a.pdf', '/100%-free', '/private/a', `/${'a'.repeat(2_000)}`, '/fine']),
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
    web.overrides.set('/sitemap.xml', { status: 302, location: '/other.xml' });
    expect((await read())!.pages).toEqual(own(['/a']));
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

  it('does not follow a published file to a disallowed address', async () => {
    publish('/robots.txt', `User-agent: *\nDisallow: /private\nSitemap: ${web.baseUrl}/private/named.xml`, 'text/plain');
    web.overrides.set('/private/named.xml', { status: 302, location: '/private/other.xml' });
    web.overrides.set('/openapi.json', { status: 302, location: '/private/spec.json' });
    await read();
    expect(web.requests.get('/private/named.xml')).toBe(1);
    expect(web.requests.has('/private/other.xml')).toBe(false);
    expect(web.requests.has('/private/spec.json')).toBe(false);
    await readPublished(web.baseUrl, { allowLocalhost: true });
    expect(web.requests.get('/private/spec.json')).toBe(1);
  });

  it('only notes the rules unless the setting is on', async () => {
    publish('/robots.txt', 'User-agent: *\nDisallow: /', 'text/plain');
    publish('/sitemap.xml', sitemap(own(['/private/a'])));
    expect(await readPublished(web.baseUrl, { allowLocalhost: true })).toEqual({
      rules: [{ allow: false, path: '/' }],
      pages: own(['/private/a']),
    });
    expect(web.requests.get('/robots.txt')).toBe(1);
    expect(web.requests.get('/openapi.json')).toBe(1);
  });

  it('goes on without robots.txt unless the setting is on', async () => {
    web.overrides.set('/robots.txt', { status: 503 });
    publish('/sitemap.xml', sitemap(own(['/a'])));
    const findings = (await readPublished(web.baseUrl, { allowLocalhost: true }))!;
    expect(findings).toEqual({ rules: undefined, pages: own(['/a']) });

    const site = await discoverSite({ url: `${web.baseUrl}/`, allowLocalhost: true, useHeadless: false });
    const fresh = addPublished(site, findings, '2026-12-30T12:00:00.000Z');
    expect(fresh.published).toMatchObject({ robotsReadAt: new Date(0).toISOString(), rules: [] });
    expect(siteBlueprintSchema.parse(fresh).published).toEqual(fresh.published);
    const known = { robotsReadAt: '2026-12-29T12:00:00.000Z', rules: [{ allow: false, path: '/b' }] };
    expect(addPublished({ ...site, published: known }, findings, '2026-12-30T12:00:00.000Z').published).toMatchObject(known);
  });

  it('forgets that rules were cut off once it reads all of them', async () => {
    const site = await discoverSite({ url: `${web.baseUrl}/`, allowLocalhost: true, useHeadless: false });
    const cut = addPublished(site, { rules: [], rulesCut: true, pages: [] }, '2026-12-30T12:00:00.000Z');
    expect(siteBlueprintSchema.parse(cut).published!.rulesCut).toBe(true);
    expect(addPublished(cut, { pages: [] }, '2026-12-30T13:00:00.000Z').published!.rulesCut).toBe(true);
    expect(addPublished(cut, { rules: [], pages: [] }, '2026-12-30T13:00:00.000Z').published!.rulesCut).toBeUndefined();
  });

  it('opens a linked item page only where robots may go', async () => {
    publish('/robots.txt', 'User-agent: *\nDisallow: /hidden', 'text/plain');
    for (const item of many('/item/', 11)) web.overrides.set(item, { status: 302, location: '/hidden' });
    const discover = (respectRobots?: boolean) =>
      discoverSite({
        url: `${web.baseUrl}/`,
        allowLocalhost: true,
        useHeadless: false,
        readPublished: true,
        respectRobots,
      });
    await discover(true);
    expect(web.requests.has('/hidden')).toBe(false);
    await discover();
    expect(web.requests.has('/hidden')).toBe(true);
  });

  it('gives up on addresses with hundreds of parts', async () => {
    const deep = '/a'.repeat(400);
    web.overrides.set('/robots.txt', { html: many(`Sitemap: ${web.baseUrl}/s`, 6).join('\n') });
    for (const name of many('/s', 6)) {
      web.overrides.set(name, { html: sitemap([`${web.baseUrl}/a`, ...many(`${web.baseUrl}${deep}${name}/`, 1_000)]) });
    }
    const { pages } = (await quickly(() => readPublished(web.baseUrl, options)))!;
    expect(pages).toEqual(own(['/a']));
  });

  it('reads the start of an index with a million entries', async () => {
    publish('/first', sitemap(own(['/a'])));
    const entries = [...own(['/first']), ...many('/part', 1_300_000)].map((path) => `<loc>${path}</loc>`);
    const zipped = gzipSync(`<sitemapindex>${entries.join('')}</sitemapindex>`);
    web.overrides.set('/robots.txt', { html: many(`Sitemap: ${web.baseUrl}/s`, 5).join('\n') });
    for (const name of many('/s', 5)) web.overrides.set(name, { html: zipped });
    expect((await quickly(() => readPublished(web.baseUrl, options)))!.pages).toEqual(own(['/a']));
  }, 60_000);

  it('drops the pages it has no time to check against the rules', async () => {
    const rules = Array.from({ length: 1_000 }, (_, at) => `Disallow: /${'*ab'.repeat(9)}*-${at}x`).join('\n');
    const names = many(`Sitemap: ${web.baseUrl}/s`, 6).join('\n');
    web.overrides.set('/robots.txt', { html: `${names}\nUser-agent: *\n${rules}` });
    for (const name of many('/s', 6)) {
      const pages = many(`${web.baseUrl}${name}/${'ab'.repeat(930)}-`, 1_000);
      web.overrides.set(name, { html: sitemap(pages) });
    }
    const { pages } = (await quickly(() => readPublished(web.baseUrl, options)))!;
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.length).toBeLessThan(6_000);
  }, 90_000);

  it('reads nothing more when the rules were cut off and the setting is on', async () => {
    publish('/robots.txt', `User-agent: *\n${many('Disallow: /x', 1_001).join('\n')}`, 'text/plain');
    publish('/sitemap.xml', sitemap(own(['/a'])));
    expect(await read()).toMatchObject({ pages: [], rulesCut: true });
    expect(web.total()).toBe(1);
    expect(await readPublished(web.baseUrl, { allowLocalhost: true })).toMatchObject({ pages: own(['/a']) });
  });

  it('counts redirects as requests', async () => {
    const moved = ['/robots.txt', '/sitemap.xml', '/openapi.json', '/swagger.json', '/v3/api-docs', '/v2/api-docs'];
    const rest = ['/api/openapi.json', '/api/swagger.json', '/swagger/v1/swagger.json', '/openapi/v1.json'];
    for (const path of [...moved, ...rest]) web.overrides.set(path, { status: 302, location: '/docs/intro' });
    expect(await readPublished(web.baseUrl, options)).toEqual({ rules: [], pages: [] });
    expect(web.total()).toBe(15);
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
      respectRobots: true,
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
