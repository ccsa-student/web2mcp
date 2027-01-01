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
  extractToolData,
  validateExtraction,
} from '../src/server/healing/contractValidator.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import {
  analyzeDomForTools,
  buildDetailTool,
} from '../src/server/discovery/domAnalyzer.js';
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

    it('detects interactive SVG link collections with clean SVG switch language selection', () => {
      const svgHtml = `
        <html><body>
          <div id="svg-container">
            <svg viewBox="0 0 800 600">
              <a href="https://en.wikipedia.org/wiki/Availability_heuristic">
                <g><switch>
                  <text systemLanguage="pt"><tspan>Heurística de disponibilidade</tspan></text>
                  <text systemLanguage="eu"><tspan>Eskuragarritasunaren heuristika</tspan></text>
                  <text><tspan>Availability heuristic</tspan></text>
                </switch></g>
              </a>
              <a href="https://en.wikipedia.org/wiki/Attentional_bias">
                <g><switch>
                  <text systemLanguage="pt"><tspan>Viés atencional</tspan></text>
                  <text><tspan>Attentional bias</tspan></text>
                </switch></g>
              </a>
              <a href="https://en.wikipedia.org/wiki/Confirmation_bias">
                <g><switch>
                  <text systemLanguage="pt"><tspan>Viés de confirmação</tspan></text>
                  <text><tspan>Confirmation bias</tspan></text>
                </switch></g>
              </a>
              <a href="https://en.wikipedia.org/wiki/Framing_effect">
                <g><switch>
                  <text systemLanguage="pt"><tspan>Efeito de enquadramento</tspan></text>
                  <text><tspan>Framing effect</tspan></text>
                </switch></g>
              </a>
              <a href="https://en.wikipedia.org/wiki/Anchoring_effect">
                <g><switch>
                  <text systemLanguage="pt"><tspan>Ancoragem</tspan></text>
                  <text><tspan>Anchoring effect</tspan></text>
                </switch></g>
              </a>
            </svg>
          </div>
        </body></html>
      `;
      const $ = cheerio.load(svgHtml);
      const tools = analyzeDomForTools($, 'https://bias.example/', extractStructuredData($, 'https://bias.example/'));
      const listTool = tools.find((t) => t.kind === 'collection');
      expect(listTool).toBeDefined();
      const extracted = extractToolData(svgHtml, listTool!, 'https://bias.example/', {}, $);
      expect(extracted.items).toHaveLength(5);
      expect(extracted.items[0]).toEqual({
        title: 'Availability heuristic',
        url: 'https://en.wikipedia.org/wiki/Availability_heuristic',
      });
      const detailTool = tools.find((t) => t.kind === 'detail');
      expect(detailTool).toBeDefined();
      expect(detailTool?.urlTemplate).toBe('https://en.wikipedia.org/wiki/Availability_heuristic');
    });

    it('adopts richer same-origin XHR HTML fragments and preserves href on constant-text links', async () => {
      const shellHtml = `
        <html>
          <head>
            <title>Cognitive Bias Codex</title>
            <meta property="og:title" content="Cognitive Bias Codex" />
          </head>
          <body>
            <div id="svg-container"></div>
            <script src="/assets/main.js"></script>
          </body>
        </html>
      `;
      const fragmentHtml = `
        <html><body>
          <div class="bias">
            <h2>Availability heuristic</h2>
            <a href="https://en.wikipedia.org/wiki/Availability_heuristic">Wikipedia Link</a>
            <div class="content"><p>A mental shortcut that relies on immediate examples that come to mind when evaluating a topic.</p></div>
          </div>
          <div class="bias">
            <h2>Confirmation bias</h2>
            <a href="https://en.wikipedia.org/wiki/Confirmation_bias">Wikipedia Link</a>
            <div class="content"><p>The tendency to search for, interpret, favor, and recall information confirming prior beliefs.</p></div>
          </div>
          <div class="bias">
            <h2>Anchoring effect</h2>
            <a href="https://en.wikipedia.org/wiki/Anchoring_effect">Wikipedia Link</a>
            <div class="content"><p>The tendency to rely too heavily on the first piece of information encountered during decisions.</p></div>
          </div>
          <div class="bias">
            <h2>Framing effect</h2>
            <a href="https://en.wikipedia.org/wiki/Framing_effect">Wikipedia Link</a>
            <div class="content"><p>Drawing different conclusions from the same information depending on how that information is presented.</p></div>
          </div>
        </body></html>
      `;
      const wikiArticleHtml = `
        <html><body>
          <main>
            <h1 id="firstHeading">Availability heuristic</h1>
            <p class="mw-empty-elt"></p>
            <p id="mwSw">The availability heuristic is a mental shortcut relying on immediate examples recalled quickly.</p>
            <div class="references"><span id="mwAdY" class="reference-accessdate">2025-11-30</span></div>
          </main>
        </body></html>
      `;

      const mockFetch = (async (input: string | URL | Request) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.includes('en.wikipedia.org')) {
          return new Response(wikiArticleHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response(shellHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }) as typeof fetch;

      const bp = await discoverSite({
        url: 'https://bias.example/',
        fetchImpl: mockFetch,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        headlessAdapter: {
          async fetchHtml() {
            return {
              html: shellHtml,
              finalUrl: 'https://bias.example/',
              statusCode: 200,
              capturedHtmlFragments: [
                {
                  url: 'https://bias.example/biases_wikipedia.html',
                  statusCode: 200,
                  contentType: 'text/html',
                  html: fragmentHtml,
                },
              ],
            };
          },
        },
      });

      expect(siteBlueprintSchema.safeParse(bp).success).toBe(true);
      expect(bp.renderedWithHeadless).toBe(true);
      expect(bp.useHeadless).toBeUndefined();

      const listTool = bp.tools.find((t) => t.name === 'list_biases');
      expect(listTool).toBeDefined();
      expect(listTool?.urlTemplate).toBe('https://bias.example/biases_wikipedia.html');
      expect(listTool?.baselineSampleCount).toBe(4);
      expect(listTool?.fields.map((f) => f.name)).toEqual(
        expect.arrayContaining(['title', 'description', 'url']),
      );

      const detailTool = bp.tools.find((t) => t.name === 'get_bias_detail');
      expect(detailTool).toBeDefined();
      expect(detailTool?.urlTemplate).toBe('https://en.wikipedia.org/wiki/Availability_heuristic');
      const descField = detailTool?.fields.find((f) => f.name === 'description');
      expect(descField).toBeDefined();
      expect(descField?.selector).not.toMatch(/^#mw/);

      const siblingWikiHtml = `
        <html><body>
          <main>
            <h1 id="firstHeading">Confirmation bias</h1>
            <p class="mw-empty-elt"></p>
            <p id="mwZZ9">Confirmation bias is the tendency to favor information confirming prior beliefs.</p>
          </main>
        </body></html>
      `;
      const siblingExtraction = extractToolData(
        siblingWikiHtml,
        detailTool!,
        'https://en.wikipedia.org/wiki/Confirmation_bias',
      );
      const siblingValidation = validateExtraction(detailTool!, siblingExtraction, siblingWikiHtml);
      expect(siblingValidation.valid).toBe(true);
      expect(siblingExtraction.items[0]).toEqual({
        title: 'Confirmation bias',
        description: 'Confirmation bias is the tendency to favor information confirming prior beliefs.',
      });

      expect(detailTool?.sourceCollectionTool).toBe('list_biases');
      expect(detailTool?.params.some((p) => p.name === 'query')).toBe(true);

      const queryMockFetch = (async (input: string | URL | Request) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.includes('biases_wikipedia.html')) {
          return new Response(fragmentHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (urlStr.includes('Confirmation_bias')) {
          return new Response(siblingWikiHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response(wikiArticleHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }) as typeof fetch;

      const resolvedByQuery = await executeTool({
        blueprint: bp,
        toolName: 'get_bias_detail',
        params: { query: 'Confirmation bias' },
        fetchOptions: {
          fetchImpl: queryMockFetch,
          lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        },
      });
      expect(resolvedByQuery.ok).toBe(true);
      expect(resolvedByQuery.url).toBe('https://en.wikipedia.org/wiki/Confirmation_bias');
      expect(resolvedByQuery.data).toEqual({
        title: 'Confirmation bias',
        description: 'Confirmation bias is the tendency to favor information confirming prior beliefs.',
      });

      const missingByQuery = await executeTool({
        blueprint: bp,
        toolName: 'get_bias_detail',
        params: { query: 'nonexistent_bias_xyz' },
        fetchOptions: {
          fetchImpl: queryMockFetch,
          lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        },
      });
      expect(missingByQuery.ok).toBe(false);
      expect(missingByQuery.errorKind).toBe('not_found');
    });

    it('rejects Parsoid generated IDs and reference dates in buildDetailTool', () => {
      expect(isHashedClass('mwSw')).toBe(true);
      expect(isHashedClass('mwAdY')).toBe(true);
      const html = `
        <html><body>
          <main>
            <h1 id="firstHeading">Framing effect</h1>
            <p class="mw-empty-elt"></p>
            <p id="mwK2">The framing effect is a cognitive bias where people decide on options based on positive or negative framing.</p>
            <ol class="references"><li><span id="mwRef1">2024-01-15</span></li></ol>
          </main>
        </body></html>
      `;
      const $ = cheerio.load(html);
      const detail = buildDetailTool($, 'https://en.wikipedia.org/wiki/Framing_effect', 'get_bias_detail');
      expect(detail).toBeDefined();
      expect(detail?.fields.map((f) => f.name)).toEqual(['title', 'description']);
      const descSel = detail?.fields.find((f) => f.name === 'description')?.selector;
      expect(descSel).not.toMatch(/^#mw/);
      expect(['p', 'main p']).toContain(descSel);
    });

    it('extracts structured entity fields from Inertia data-page payloads in buildDetailTool and generalizes to sibling pages', () => {
      const makeYcHtml = (company: Record<string, unknown>) => {
        const payload = JSON.stringify({
          component: 'Companies/ShowPage',
          props: { company },
        }).replace(/"/g, '&quot;');
        return `<html><head><title>${String(company.name)}</title></head><body><div id="app" data-page="${payload}"></div></body></html>`;
      };

      const airbnbHtml = makeYcHtml({
        name: 'Airbnb',
        one_liner: 'Book accommodations around the world.',
        long_description: 'Founded in August of 2008 and based in San Francisco, California, Airbnb is a trusted community marketplace.',
        website: 'http://airbnb.com',
        batch_name: 'Winter 2009',
        year_founded: 2008,
        team_size: 6132,
        ycdc_status: 'Public',
        location: 'San Francisco',
        primary_group_partner: { full_name: 'Garry Tan' },
        tags: ['Marketplace', 'Travel'],
        founders: [
          { full_name: 'Brian Chesky', title: 'Founder/CEO' },
          { full_name: 'Nathan Blecharczyk', title: 'Founder/CTO' },
        ],
      });

      const stripeHtml = makeYcHtml({
        name: 'Stripe',
        one_liner: 'Economic infrastructure for the internet.',
        long_description: 'Stripe builds payment processing software and APIs for internet businesses of every size.',
        website: 'https://stripe.com',
        batch_name: 'Summer 2009',
        year_founded: 2010,
        team_size: 8000,
        ycdc_status: 'Active',
        location: 'South San Francisco',
        primary_group_partner: { full_name: 'Paul Graham' },
        tags: ['Fintech', 'API'],
        founders: [
          { full_name: 'Patrick Collison', title: 'CEO' },
          { full_name: 'John Collison', title: 'President' },
        ],
      });

      const $airbnb = cheerio.load(airbnbHtml);
      const detail = buildDetailTool($airbnb, 'https://www.ycombinator.com/companies/airbnb', 'get_company_detail');
      expect(detail).toBeDefined();
      expect(detail?.fields.map((f) => f.name)).toEqual([
        'title',
        'tagline',
        'description',
        'website',
        'batch',
        'founded',
        'team_size',
        'status',
        'location',
        'primary_partner',
        'tags',
        'founders',
      ]);

      const airbnbExt = extractToolData(airbnbHtml, detail!, 'https://www.ycombinator.com/companies/airbnb');
      expect(validateExtraction(detail!, airbnbExt, airbnbHtml).valid).toBe(true);
      expect(airbnbExt.data).toMatchObject({
        title: 'Airbnb',
        tagline: 'Book accommodations around the world.',
        website: 'http://airbnb.com',
        batch: 'Winter 2009',
        founded: 2008,
        team_size: 6132,
        status: 'Public',
        location: 'San Francisco',
        primary_partner: 'Garry Tan',
        tags: 'Marketplace, Travel',
        founders: 'Brian Chesky (Founder/CEO), Nathan Blecharczyk (Founder/CTO)',
      });

      const stripeExt = extractToolData(stripeHtml, detail!, 'https://www.ycombinator.com/companies/stripe');
      expect(validateExtraction(detail!, stripeExt, stripeHtml).valid).toBe(true);
      expect(stripeExt.data).toMatchObject({
        title: 'Stripe',
        tagline: 'Economic infrastructure for the internet.',
        website: 'https://stripe.com',
        batch: 'Summer 2009',
        founded: 2010,
        team_size: 8000,
        location: 'South San Francisco',
        primary_partner: 'Paul Graham',
      });
    });

    it('extracts prose div description, og:title fallback, and caps date fields on DOM-only detail pages', () => {
      const html = `
        <html>
          <head><meta property="og:title" content="Acme Labs" /></head>
          <body>
            <main>
              <div class="prose max-w-full">Acme Labs builds reliable robotics software for automated warehouse logistics and fleet coordination across continents.</div>
              <div class="facts">
                <div><span>Founded:</span><span>2021</span></div>
                <div><span>Location:</span><span>London</span></div>
              </div>
              <div class="news">
                <div class="d1">Oct 23, 2026</div>
                <div class="d2">May 09, 2023</div>
                <div class="d3">May 03, 2023</div>
                <div class="d4">Mar 16, 2023</div>
                <div class="d5">Feb 02, 2023</div>
              </div>
            </main>
          </body>
        </html>
      `;
      const $ = cheerio.load(html);
      const detail = buildDetailTool($, 'https://acme.example/company', 'get_company_detail');
      expect(detail).toBeDefined();
      const names = detail?.fields.map((f) => f.name) ?? [];
      expect(names).toContain('title');
      expect(names).toContain('description');
      const dateFields = (detail?.fields ?? []).filter((f) => f.valueType === 'date');
      expect(dateFields.length).toBeLessThanOrEqual(1);

      const ext = extractToolData(html, detail!, 'https://acme.example/company');
      expect(validateExtraction(detail!, ext, html).valid).toBe(true);
      const rec = ext.data as Record<string, unknown>;
      expect(rec.title).toBe('Acme Labs');
      expect(String(rec.description)).toContain('Acme Labs builds reliable robotics software');
    });
  });

  describe('trying several linked items', () => {
    const discoverItems = async (links: string[], robots = '', redirects: Record<string, string> = {}) => {
      const seen = new Map<string, Headers>();
      const items = links.map(
        (link, at) =>
          `<li class="item"><h3 class="title"><a href="${link}">Lamp number ${at}</a></h3><p class="price">$${at + 4}.00</p></li>`,
      );
      const { tools } = await discoverSite({
        url: 'https://shop.example/',
        useHeadless: false,
        readPublished: true,
        respectRobots: true,
        headers: { 'X-Key': 'mine' },
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (input, init) => {
          const url = String(input);
          seen.set(url, new Headers(init?.headers));
          if (url.endsWith('/robots.txt')) return new Response(robots, { headers: { 'content-type': 'text/plain' } });
          const location = redirects[new URL(url).pathname];
          if (location) return new Response(null, { status: 302, headers: { location } });
          const main = url === 'https://shop.example/' ? `<h1>Shop</h1><ul>${items.join('')}</ul>` : '<h1>Lamp</h1>';
          return new Response(`<main>${main}</main>`, { headers: { 'content-type': 'text/html' } });
        },
      });
      return { seen, detail: tools.find((tool) => tool.sourceCollectionTool) };
    };

    it('opens no action and keeps saved headers on the site', async () => {
      const { seen } = await discoverItems(['/item/1', '/item/2/delete', 'https://other.example/item/3']);
      expect(seen.get('https://shop.example/item/1')?.get('x-key')).toBe('mine');
      expect(seen.get('https://other.example/item/3')?.has('x-key')).toBe(false);
      expect(seen.has('https://shop.example/item/2/delete')).toBe(false);
    });

    it('opens no ticket action as the linked item', async () => {
      const { seen, detail } = await discoverItems(['/tickets/1/close', '/ticket?id=1&action=close', '/item/2']);
      expect([...seen.keys()].filter((url) => /close/.test(url))).toEqual([]);
      expect(detail?.urlTemplate).toBe('https://shop.example/item/2');
    });

    it('opens no action when it comes first or behind a redirect', async () => {
      const { seen, detail } = await discoverItems(['/buy/1', '/item/2/cancel', '/item/3'], '', { '/item/3': '/abmelden' });
      expect([...seen.keys()].filter((url) => /buy|cancel|abmelden/.test(url))).toEqual([]);
      expect(seen.has('https://shop.example/item/3')).toBe(true);
      expect(detail?.urlTemplate).toBe('https://shop.example/item/3');
      expect((await discoverItems(['/buy/1', '/cart/clear', '/account/close'])).detail).toBeUndefined();
    });

    it('goes on when robots.txt closes the first', async () => {
      const { seen, detail } = await discoverItems(['/item/1', '/item/2', '/item/3'], 'User-agent: *\nDisallow: /item/1');
      expect(seen.has('https://shop.example/item/1')).toBe(false);
      expect(seen.has('https://shop.example/item/2')).toBe(true);
      expect(detail?.lastVerifiedAt).toBeDefined();
    });
  });
});
