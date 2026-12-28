import http from 'node:http';
import * as cheerio from 'cheerio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { siteBlueprintSchema } from '../src/shared/schemas.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import {
  assertSafeUrl,
  closeHeadlessBrowser,
  fetchPage,
  getHeadlessEnvironmentStatus,
  isTransientHttpStatus,
  UnsafeUrlError,
} from '../src/server/discovery/fetcher.js';
import {
  inferValueType,
  jaccardSimilarity,
  matchesValueType,
} from '../src/server/discovery/fingerprint.js';
import {
  extractStructuredData,
  resolveJsonPath,
} from '../src/server/discovery/structuredExtractor.js';
import {
  buildCleanSelector,
  buildDomSkeleton,
  isHashedClass,
  stripHashedSuffix,
} from '../src/server/healing/selectorUtils.js';
import {
  LAB_JOBS,
  LAB_PRODUCTS,
  renderJobsListHtml,
  renderShopDetailHtml,
  renderShopListHtml,
} from '../src/server/lab/driftLabRouter.js';

describe('Discovery & Fetcher', () => {
  let server: http.Server;
  let baseUrl = '';
  let flakyHits = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/shop') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderShopListHtml('v1', LAB_PRODUCTS));
        return;
      }
      if (url.pathname === '/jobs') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderJobsListHtml('v1', LAB_JOBS));
        return;
      }
      if (url.pathname === '/detail') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderShopDetailHtml('v1', LAB_PRODUCTS[0]));
        return;
      }
      if (url.pathname === '/flaky') {
        flakyHits++;
        if (flakyHits < 2) {
          res.writeHead(503, { 'content-type': 'text/plain' });
          res.end('Service Unavailable');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body><h1>Recovered</h1></body></html>');
        return;
      }
      if (url.pathname === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body>Too late</body></html>');
          }
        }, 600);
        return;
      }
      if (url.pathname === '/headers') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<html><body><p id="hdr">${req.headers['x-custom-token'] ?? ''}</p></body></html>`);
        return;
      }
      if (url.pathname === '/redirect-meta') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (url.pathname === '/hn') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>Hacker News Synthetic</title></head>
  <body>
    <table class="itemlist">
      <tbody>
        <tr class="athing">
          <td class="title"><span class="rank">1.</span></td>
          <td class="title"><span class="titleline"><a href="https://example.com/hn-1">Self-Healing MCP Servers for Live Web Pages</a></span></td>
        </tr>
        <tr class="athing">
          <td class="title"><span class="rank">2.</span></td>
          <td class="title"><span class="titleline"><a href="https://example.com/hn-2">Deterministic DOM Synthesis Without LLM Keys</a></span></td>
        </tr>
        <tr class="athing">
          <td class="title"><span class="rank">3.</span></td>
          <td class="title"><span class="titleline"><a href="https://example.com/hn-3">Zero-Drift Browser Automation With Playwright</a></span></td>
        </tr>
      </tbody>
    </table>
  </body>
</html>`);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await closeHeadlessBrowser();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe('SSRF guard', () => {
    it('blocks unsafe protocols, metadata hosts, private IPs, and localhost without opt-in', () => {
      const blockedUrls = [
        'file:///etc/passwd',
        'javascript:alert(1)',
        'ftp://example.com/data',
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://10.0.0.1/admin',
        'http://192.168.1.10/router',
        'http://172.16.5.2/internal',
        'http://100.64.0.1/cgnat',
        'http://0.0.0.0:4321/',
        'http://[fe80::1]/',
        'http://[fc00::1]/',
        'http://localhost:4321/lab/shop',
        'http://127.0.0.1:4321/lab/shop',
        'http://sub.localhost/test',
        'http://[::1]:4321/',
        'not-a-valid-url',
      ];

      for (const bad of blockedUrls) {
        expect(() => assertSafeUrl(bad), `Expected "${bad}" to be blocked`).toThrow(UnsafeUrlError);
      }

      expect(assertSafeUrl('https://example.com/products').hostname).toBe('example.com');
      expect(assertSafeUrl('http://127.0.0.1:4321/lab/shop', { allowLocalhost: true }).hostname).toBe(
        '127.0.0.1',
      );
      expect(assertSafeUrl('http://localhost:4321/lab/shop', { allowLocalhost: true }).hostname).toBe(
        'localhost',
      );
      expect(() =>
        assertSafeUrl('http://169.254.169.254/latest/meta-data', { allowLocalhost: true }),
      ).toThrow(UnsafeUrlError);
    });

    it('blocks IPv4-mapped IPv6 metadata and private addresses', () => {
      expect(() => assertSafeUrl('http://[::ffff:169.254.169.254]/latest/meta-data')).toThrow(
        UnsafeUrlError,
      );
      expect(() => assertSafeUrl('http://[::ffff:10.0.0.1]/internal')).toThrow(UnsafeUrlError);
      expect(() => assertSafeUrl('http://[::ffff:127.0.0.1]/secret')).toThrow(UnsafeUrlError);
    });

    it('blocks HTTP 302 redirects to metadata hosts before connecting', async () => {
      const requestedUrls: string[] = [];
      const spyFetch: typeof fetch = async (input, init) => {
        const u = typeof input === 'string' ? input : input.toString();
        requestedUrls.push(u);
        return globalThis.fetch(input, init);
      };

      await expect(
        fetchPage(`${baseUrl}/redirect-meta`, {
          allowLocalhost: true,
          maxRetries: 0,
          fetchImpl: spyFetch,
        }),
      ).rejects.toThrow(UnsafeUrlError);

      expect(requestedUrls).toEqual([`${baseUrl}/redirect-meta`]);
      expect(requestedUrls.some((u) => u.includes('169.254.169.254'))).toBe(false);
    });
  });

  describe('HTTP fetcher behavior', () => {
    it('retries transient HTTP 503 responses and passes custom headers', async () => {
      flakyHits = 0;
      const res = await fetchPage(`${baseUrl}/flaky`, {
        allowLocalhost: true,
        maxRetries: 2,
        retryDelayMs: 10,
      });
      expect(res.ok).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(res.html).toContain('Recovered');
      expect(flakyHits).toBe(2);

      const hdrRes = await fetchPage(`${baseUrl}/headers`, {
        allowLocalhost: true,
        headers: { 'x-custom-token': 'alpha-99' },
      });
      expect(hdrRes.ok).toBe(true);
      expect(hdrRes.html).toContain('alpha-99');
    });

    it('handles timeouts as transient errors and supports pluggable headless adapter', async () => {
      const slow = await fetchPage(`${baseUrl}/slow`, {
        allowLocalhost: true,
        timeoutMs: 80,
        maxRetries: 0,
      });
      expect(slow.ok).toBe(false);
      expect(slow.transientError).toBe(true);
      expect(slow.error).toContain('timed out');

      const headless = await fetchPage(`${baseUrl}/shop`, {
        allowLocalhost: true,
        useHeadless: true,
        headlessAdapter: {
          async fetchHtml(url) {
            return {
              html: '<html><body><main><h1>Rendered SPA</h1></main></body></html>',
              finalUrl: url,
              statusCode: 200,
            };
          },
        },
      });
      expect(headless.ok).toBe(true);
      expect(headless.html).toContain('Rendered SPA');

      const fallbackHeadless = await fetchPage(`${baseUrl}/headers`, {
        allowLocalhost: true,
        useHeadless: true,
      });
      expect(fallbackHeadless.ok).toBe(true);
      expect(isTransientHttpStatus(503)).toBe(true);
      expect(isTransientHttpStatus(429)).toBe(true);
      expect(isTransientHttpStatus(404)).toBe(false);
      expect(typeof getHeadlessEnvironmentStatus().edgePath).toBe('string');
    });
  });

  describe('structured extraction, fingerprints & selector utilities', () => {
    it('extracts JSON-LD @graph, OpenGraph, __NEXT_DATA__, __NUXT_DATA__, and RSS feeds', () => {
      const html = `<!doctype html><html><head>
        <meta property="og:title" content="Demo Store" />
        <meta property="og:description" content="Best outdoor gear" />
        <meta name="author" content="Northstar" />
        <link rel="alternate" type="application/rss+xml" title="Updates" href="/rss.xml" />
        <script type="application/ld+json">${JSON.stringify({
          '@context': 'https://schema.org',
          '@graph': [
            { '@type': 'Product', name: 'Summit Pack', offers: { price: 179, priceCurrency: 'USD' } },
          ],
        })}</script>
        <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: { pageProps: { items: [{ title: 'Item A' }] } },
        })}</script>
      </head><body></body></html>`;

      const $ = cheerio.load(html);
      const extracted = extractStructuredData($, 'https://example.com/catalog');
      expect(extracted.summary.jsonLdTypes).toContain('Product');
      expect(extracted.openGraph['og:title']).toBe('Demo Store');
      expect(extracted.metaTags.author).toBe('Northstar');
      expect(extracted.summary.hasNextData).toBe(true);
      expect(extracted.feeds).toEqual([
        { title: 'Updates', type: 'application/rss+xml', href: 'https://example.com/rss.xml' },
      ]);
      expect(resolveJsonPath(extracted.jsonLdBlocks[0], 'offers.price')).toBe(179);
      expect(resolveJsonPath(extracted.nextData, 'props.pageProps.items[0].title')).toBe('Item A');
    });

    it('strips hashed CSS-in-JS suffixes and generates clean selectors and compact DOM skeletons', () => {
      expect(isHashedClass('Card_root__x9f2a')).toBe(true);
      expect(isHashedClass('card_x8f2a')).toBe(true);
      expect(isHashedClass('css-1ab2cd')).toBe(true);
      expect(isHashedClass('sc-bdVaJa')).toBe(true);
      expect(isHashedClass('product-card')).toBe(false);

      expect(stripHashedSuffix('Card_root__x9f2a')).toBe('Card_root');
      expect(stripHashedSuffix('card_x8f2a')).toBe('card');
      expect(stripHashedSuffix('css-1ab2cd')).toBeNull();
      expect(stripHashedSuffix('sc-bdVaJa')).toBeNull();
      expect(stripHashedSuffix('product-card')).toBe('product-card');

      expect(inferValueType(['$129.99', '$84.50'])).toBe('price');
      expect(inferValueType(['2026-12-26', '2026-12-25'])).toBe('date');
      expect(inferValueType(['ops@example.com'])).toBe('email');
      expect(matchesValueType('$145,000 - $170,000', 'price')).toBe(true);
      expect(jaccardSimilarity(['price', 'usd'], ['price', 'cost'])).toBeCloseTo(1 / 3, 5);

      const $ = cheerio.load(
        '<html><body><main><div class="Card_root__x9f2a" data-testid="card"><span class="Price_val__p7z1">$42.00</span></div><script>alert(1)</script></main></body></html>',
      );
      const cardEl = $('div')[0];
      expect(buildCleanSelector($, cardEl)).toBe('[data-testid="card"]');
      const skeleton = buildDomSkeleton($, 500);
      expect(skeleton).toContain('data-testid="card"');
      expect(skeleton).not.toContain('alert(1)');
    });
  });

  describe('discoverSite end-to-end against card grid, table, and detail pages', () => {
    it('discovers repeating card collections, tables, search forms, and detail pages', async () => {
      const shopBp = await discoverSite({
        url: `${baseUrl}/shop`,
        allowLocalhost: true,
      });
      expect(siteBlueprintSchema.safeParse(shopBp).success).toBe(true);
      expect(shopBp.version).toBe(1);
      expect(shopBp.tools.map((t) => t.name)).toContain('list_products');
      expect(shopBp.tools.map((t) => t.name)).toContain('search_products');
      const listProducts = shopBp.tools.find((t) => t.name === 'list_products');
      expect(listProducts?.baselineSampleCount).toBe(10);
      expect(listProducts?.fields.some((f) => f.valueType === 'price')).toBe(true);

      const jobsBp = await discoverSite({
        url: `${baseUrl}/jobs`,
        allowLocalhost: true,
      });
      expect(siteBlueprintSchema.safeParse(jobsBp).success).toBe(true);
      expect(jobsBp.tools.map((t) => t.name)).toContain('list_jobs');
      const listJobs = jobsBp.tools.find((t) => t.name === 'list_jobs');
      expect(listJobs?.baselineSampleCount).toBe(10);

      const detailBp = await discoverSite({
        url: `${baseUrl}/detail`,
        allowLocalhost: true,
      });
      expect(siteBlueprintSchema.safeParse(detailBp).success).toBe(true);
      expect(detailBp.structuredData?.jsonLdTypes).toContain('Product');
      expect(detailBp.tools.some((t) => t.kind === 'detail')).toBe(true);
      expect(detailBp.tools.some((t) => t.kind === 'structured')).toBe(true);
    });

    it('assigns rank and real headline title on Hacker News duplicate-class tables', async () => {
      const hnBp = await discoverSite({
        url: `${baseUrl}/hn`,
        allowLocalhost: true,
      });
      expect(siteBlueprintSchema.safeParse(hnBp).success).toBe(true);
      const listTool = hnBp.tools.find((t) => t.kind === 'collection');
      expect(listTool).toBeDefined();
      const rankField = listTool?.fields.find((f) => f.name === 'rank');
      const titleField = listTool?.fields.find((f) => f.name === 'title');
      const urlField = listTool?.fields.find((f) => f.name === 'url');
      expect(rankField).toBeDefined();
      expect(titleField).toBeDefined();
      expect(urlField).toBeDefined();
      expect(rankField?.fingerprint.sampleValues[0]).toBe('1.');
      expect(titleField?.fingerprint.sampleValues[0]).toBe('Self-Healing MCP Servers for Live Web Pages');
      expect(titleField?.fingerprint.sampleValues[0]).not.toMatch(/^\d+\.$/);
      expect(urlField?.fingerprint.sampleValues[0]).toBe('https://example.com/hn-1');
    });
  });
});
