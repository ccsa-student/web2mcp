import http from 'node:http';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CapturedApiEndpoint, ExecutionResult, SiteBlueprint } from '../src/shared/types.js';
import {
  isNonPrimaryApiCandidate,
  scoreCapturedApiForPromotion,
} from '../src/server/discovery/apiPromoter.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { buildGroupSelector } from '../src/server/discovery/domAnalyzer.js';
import { closeHeadlessBrowser } from '../src/server/discovery/fetcher.js';
import { isBotChallengePage } from '../src/server/healing/authGuard.js';
import { dedupeCollectionItems } from '../src/server/healing/contractValidator.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import {
  extractCssModuleParts,
  isHashedClass,
  stripHashedSuffix,
} from '../src/server/healing/selectorUtils.js';

describe('Hybrid JSON-to-DOM fallback and real-world DOM discovery', () => {
  let server: http.Server;
  let baseUrl = '';
  let apiMode: '200' | '401' | '403' | '404' | 'maintenance' = '200';

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');

      if (url.pathname === '/hybrid-catalog') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>Hybrid Catalog</title></head>
  <body>
    <main>
      <div class="product-list">
        <article class="product-card">
          <h2 class="title"><a href="/item/1">Quantum Router X1</a></h2>
          <span class="price">$199.00</span>
          <span class="stock">In stock</span>
        </article>
        <article class="product-card">
          <h2 class="title"><a href="/item/2">Fiber Switch Pro</a></h2>
          <span class="price">$249.00</span>
          <span class="stock">In stock</span>
        </article>
        <article class="product-card">
          <h2 class="title"><a href="/item/3">Mesh Beacon Mini</a></h2>
          <span class="price">$89.00</span>
          <span class="stock">In stock</span>
        </article>
        <article class="product-card">
          <h2 class="title"><a href="/item/4">Edge Gateway S4</a></h2>
          <span class="price">$329.00</span>
          <span class="stock">In stock</span>
        </article>
      </div>
    </main>
  </body>
</html>`);
        return;
      }

      if (url.pathname === '/api/hybrid-items') {
        if (apiMode === '401') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        if (apiMode === '403') {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden' }));
          return;
        }
        if (apiMode === '404') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not Found' }));
          return;
        }
        if (apiMode === 'maintenance') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              version: 'v4',
              maintenance: true,
              message: 'Scheduled maintenance',
              items: [],
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [
              { title: 'Quantum Router X1', price: '$199.00', url: `${baseUrl}/item/1` },
              { title: 'Fiber Switch Pro', price: '$249.00', url: `${baseUrl}/item/2` },
              { title: 'Mesh Beacon Mini', price: '$89.00', url: `${baseUrl}/item/3` },
              { title: 'Edge Gateway S4', price: '$329.00', url: `${baseUrl}/item/4` },
            ],
          }),
        );
        return;
      }

      if (url.pathname === '/mixed-table') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>Root Zone Table</title></head>
  <body>
    <main>
      <table id="tld-table">
        <thead>
          <tr><th>Domain</th><th>Type</th><th>Manager</th></tr>
        </thead>
        <tbody>
          <tr class="muted"><td><a href="/db/aaa">.aaa</a></td><td>generic</td><td>AAA Org</td></tr>
          <tr><td><a href="/db/com">.com</a></td><td>generic</td><td>VeriSign Inc</td></tr>
          <tr><td><a href="/db/org">.org</a></td><td>generic</td><td>Public Interest Registry</td></tr>
          <tr class="muted"><td><a href="/db/old">.old</a></td><td>retired</td><td>Retired Registry</td></tr>
          <tr><td><a href="/db/net">.net</a></td><td>generic</td><td>VeriSign Inc</td></tr>
          <tr><td><a href="/db/edu">.edu</a></td><td>sponsored</td><td>EDUCAUSE</td></tr>
        </tbody>
      </table>
    </main>
  </body>
</html>`);
        return;
      }

      if (url.pathname === '/hn-table') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>HN Layout Table</title></head>
  <body>
    <table class="itemlist">
      <tbody>
        <tr class="athing">
          <td class="title"><span class="rank">1.</span></td>
          <td class="title"><span class="titleline"><a href="https://example.com/1">First Story Headline</a></span></td>
        </tr>
        <tr><td colspan="2" class="subtext">120 points by alice</td></tr>
        <tr class="athing">
          <td class="title"><span class="rank">2.</span></td>
          <td class="title"><span class="titleline"><a href="https://example.com/2">Second Story Headline</a></span></td>
        </tr>
        <tr><td colspan="2" class="subtext">85 points by bob</td></tr>
        <tr class="athing">
          <td class="title"><span class="rank">3.</span></td>
          <td class="title"><span class="titleline"><a href="https://example.com/3">Third Story Headline</a></span></td>
        </tr>
        <tr><td colspan="2" class="subtext">42 points by carol</td></tr>
        <tr class="athing">
          <td class="title"><span class="rank">4.</span></td>
          <td class="title"><span class="titleline"><a href="https://example.com/4">Fourth Story Headline</a></span></td>
        </tr>
        <tr><td colspan="2" class="subtext">19 points by dave</td></tr>
      </tbody>
    </table>
  </body>
</html>`);
        return;
      }

      if (url.pathname === '/arxiv-dl') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>Academic Preprints</title></head>
  <body>
    <div class="paging">
      <a href="/arxiv-dl?skip=0">1-50</a>
      <a href="/arxiv-dl?skip=50">51-100</a>
      <a href="/arxiv-dl?skip=100">101-150</a>
    </div>
    <div class="paging">
      <a href="/arxiv-dl?skip=0">1-50</a>
      <a href="/arxiv-dl?skip=50">51-100</a>
      <a href="/arxiv-dl?skip=100">101-150</a>
    </div>
    <dl id="articles">
      <dt><a href="/abs/2601.00001">arXiv:2601.00001</a></dt>
      <dd>
        <div class="meta">
          <div class="list-title"><span class="descriptor">Title:</span> Self-Healing Web Agents</div>
          <div class="list-authors"><span class="descriptor">Authors:</span> <a href="/author/alice">Alice Smith</a></div>
          <div class="list-subjects"><span class="descriptor">Subjects:</span> Artificial Intelligence (cs.AI)</div>
        </div>
      </dd>
      <dt><a href="/abs/2601.00002">arXiv:2601.00002</a></dt>
      <dd>
        <div class="meta">
          <div class="list-title"><span class="descriptor">Title:</span> Deterministic DOM Synthesis</div>
          <div class="list-authors"><span class="descriptor">Authors:</span> <a href="/author/bob">Bob Jones</a></div>
          <div class="list-subjects"><span class="descriptor">Subjects:</span> Machine Learning (cs.LG)</div>
        </div>
      </dd>
      <dt><a href="/abs/2601.00003">arXiv:2601.00003</a></dt>
      <dd>
        <div class="meta">
          <div class="list-title"><span class="descriptor">Title:</span> Hybrid API Promotion</div>
          <div class="list-authors"><span class="descriptor">Authors:</span> <a href="/author/carol">Carol Lee</a></div>
          <div class="list-subjects"><span class="descriptor">Subjects:</span> Software Engineering (cs.SE)</div>
        </div>
      </dd>
      <dt><a href="/abs/2601.00004">arXiv:2601.00004</a></dt>
      <dd>
        <div class="meta">
          <div class="list-title"><span class="descriptor">Title:</span> Schema-Guided Extraction</div>
          <div class="list-authors"><span class="descriptor">Authors:</span> <a href="/author/dave">Dave Patel</a></div>
          <div class="list-subjects"><span class="descriptor">Subjects:</span> Computation and Language (cs.CL)</div>
        </div>
      </dd>
    </dl>
  </body>
</html>`);
        return;
      }

      if (url.pathname === '/stories-filler') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>Stories Feed</title></head>
  <body>
    <nav class="paging">
      <a href="/stories-filler?p=1">1</a>
      <a href="/stories-filler?p=2">2</a>
      <a href="/stories-filler?p=3">3</a>
    </nav>
    <ol class="stories-list">
      <li class="story">
        <a class="title" href="https://example.com/s1">Zero-Copy Streams in Rust</a>
        <span class="byline-label">authored by</span>
        <span class="sep">|</span>
        <span class="action">Star</span>
        <span class="availability">In stock</span>
      </li>
      <li class="story">
        <a class="title" href="https://example.com/s2">SQLite WAL Internals</a>
        <span class="byline-label">authored by</span>
        <span class="sep">|</span>
        <span class="action">Star</span>
        <span class="availability">In stock</span>
      </li>
      <li class="story">
        <a class="title" href="https://example.com/s3">HTTP/3 Congestion Control</a>
        <span class="byline-label">authored by</span>
        <span class="sep">|</span>
        <span class="action">Star</span>
        <span class="availability">In stock</span>
      </li>
      <li class="story">
        <a class="title" href="https://example.com/s4">TypeScript Compiler Architecture</a>
        <span class="byline-label">authored by</span>
        <span class="sep">|</span>
        <span class="action">Star</span>
        <span class="availability">In stock</span>
      </li>
      <li class="story">
        <a class="title" href="https://example.com/s5">Distributed Consensus in Practice</a>
        <span class="byline-label">authored by</span>
        <span class="sep">|</span>
        <span class="action">Star</span>
        <span class="availability">In stock</span>
      </li>
    </ol>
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

  it('falls back from json_api to paired DOM tool on 401, 403, and unhealable 404, while refusing fallback on v4 maintenance', async () => {
    const discovered = await discoverSite({
      url: `${baseUrl}/hybrid-catalog`,
      slug: 'hybrid-catalog',
      allowLocalhost: true,
    });
    const domTool = discovered.tools.find((t) => t.kind === 'collection');
    expect(domTool).toBeDefined();

    const hybridBlueprint: SiteBlueprint = {
      ...discovered,
      tools: [
        {
          id: 'tool-hybrid-api',
          name: 'fetch_items_api',
          description: 'Direct JSON API tool with DOM fallback',
          kind: 'collection',
          method: 'GET',
          urlTemplate: `${baseUrl}/api/hybrid-items`,
          sourceMode: 'json_api',
          fallbackToolName: domTool!.name,
          itemsJsonPath: 'items',
          fields: [
            {
              name: 'title',
              description: 'Item title',
              strategy: 'json_api',
              selector: 'title',
              jsonPath: 'title',
              valueType: 'text',
              required: true,
              fallbackSelectors: [],
              fingerprint: {
                valueType: 'text',
                lengthMin: 16,
                lengthMax: 18,
                lengthAvg: 17,
                semanticTokens: ['title'],
                preferredTags: ['json'],
                attributeHints: [],
                structuralDepth: 1,
                sampleValues: ['Quantum Router X1', 'Fiber Switch Pro'],
              },
            },
            {
              name: 'price',
              description: 'Item price',
              strategy: 'json_api',
              selector: 'price',
              jsonPath: 'price',
              valueType: 'price',
              required: true,
              fallbackSelectors: [],
              fingerprint: {
                valueType: 'price',
                lengthMin: 6,
                lengthMax: 7,
                lengthAvg: 7,
                semanticTokens: ['price'],
                preferredTags: ['json'],
                attributeHints: [],
                structuralDepth: 1,
                sampleValues: ['$199.00', '$249.00'],
              },
            },
          ],
          params: [],
          minItems: 2,
        },
        ...discovered.tools,
      ],
    };

    apiMode = '200';
    const okApi = (await executeTool({
      blueprint: hybridBlueprint,
      toolName: 'fetch_items_api',
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(okApi.ok).toBe(true);
    expect(okApi.sourceMode).toBe('json_api');
    expect(okApi.fallbackUsed).toBeUndefined();
    expect(okApi.itemCount).toBe(4);

    for (const status of ['401', '403', '404'] as const) {
      apiMode = status;
      const fallbackRes = (await executeTool({
        blueprint: hybridBlueprint,
        toolName: 'fetch_items_api',
        allowLocalhost: true,
      })) as ExecutionResult<Array<Record<string, unknown>>>;
      expect(fallbackRes.ok).toBe(true);
      expect(fallbackRes.toolName).toBe('fetch_items_api');
      expect(fallbackRes.sourceMode).toBe('html');
      expect(fallbackRes.fallbackUsed).toBe(true);
      expect(fallbackRes.fallbackFromTool).toBe(domTool!.name);
      expect(fallbackRes.itemCount).toBe(4);
      expect(fallbackRes.data.map((r) => String(r.title ?? ''))).toContain('Quantum Router X1');
    }

    apiMode = 'maintenance';
    const maintenanceRes = await executeTool({
      blueprint: hybridBlueprint,
      toolName: 'fetch_items_api',
      allowLocalhost: true,
    });
    expect(maintenanceRes.ok).toBe(false);
    expect(maintenanceRes.sourceMode).toBe('json_api');
    expect(maintenanceRes.fallbackUsed).toBeUndefined();
    expect(maintenanceRes.fallbackFromTool).toBeUndefined();
    apiMode = '200';
  });

  it('groups mixed tr.muted and unclassed tr rows in the same tbody while keeping HN tr.athing isolated', async () => {
    const mixedBp = await discoverSite({
      url: `${baseUrl}/mixed-table`,
      slug: 'mixed-table',
      allowLocalhost: true,
    });
    const mixedTool = mixedBp.tools.find((t) => t.kind === 'collection');
    expect(mixedTool).toBeDefined();
    expect(mixedTool?.containerSelector).not.toBe('tr.muted');

    const mixedExec = (await executeTool({
      blueprint: mixedBp,
      toolName: mixedTool!.name,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(mixedExec.ok).toBe(true);
    expect(mixedExec.itemCount).toBe(6);

    const hnBp = await discoverSite({
      url: `${baseUrl}/hn-table`,
      slug: 'hn-table',
      allowLocalhost: true,
    });
    const hnTool = hnBp.tools.find((t) => t.kind === 'collection');
    expect(hnTool).toBeDefined();
    expect(hnTool?.containerSelector).toBe('tr.athing');

    const hnExec = (await executeTool({
      blueprint: hnBp,
      toolName: hnTool!.name,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(hnExec.ok).toBe(true);
    expect(hnExec.itemCount).toBe(4);
  });

  it('discovers dl academic preprint lists as linked terms with their definitions and ignores .paging containers', async () => {
    const arxivBp = await discoverSite({
      url: `${baseUrl}/arxiv-dl`,
      slug: 'arxiv-dl',
      allowLocalhost: true,
    });
    const listTool = arxivBp.tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.containerSelector).toMatch(/> dt$/);
    expect(listTool?.containerSelector).not.toContain('paging');

    const exec = (await executeTool({
      blueprint: arxivBp,
      toolName: listTool!.name,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(exec.ok).toBe(true);
    expect(exec.itemCount).toBe(4);
    const serialized = JSON.stringify(exec.data);
    expect(serialized).toContain('Self-Healing Web Agents');
    expect(serialized).toContain('Alice Smith');
    expect(exec.data?.every((item) => /\/abs\/[\d.]+$/.test(String(item.url)))).toBe(true);
  });

  it('prunes constant filler fields while keeping domain status tokens and pluralizes story to stories', async () => {
    const storiesBp = await discoverSite({
      url: `${baseUrl}/stories-filler`,
      slug: 'stories-filler',
      allowLocalhost: true,
    });
    const listTool = storiesBp.tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.name).toBe('list_stories');
    expect(storiesBp.tools.some((t) => t.name === 'search_stories')).toBe(true);
    expect(listTool?.containerSelector).not.toContain('paging');

    const exec = (await executeTool({
      blueprint: storiesBp,
      toolName: listTool!.name,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(exec.ok).toBe(true);
    expect(exec.itemCount).toBe(5);

    const firstRowValues = Object.values(exec.data[0] ?? {}).map((v) => String(v));
    expect(firstRowValues).not.toContain('|');
    expect(firstRowValues).not.toContain('authored by');
    expect(firstRowValues).not.toContain('Star');
    expect(firstRowValues).toContain('In stock');
  });

  it('prefers same-origin primary catalog API over larger third-party APIs and skips non-primary widgets over a real DOM list', async () => {
    const pageUrl = 'https://catalog.example/models';
    const html = `<!doctype html>
<html>
  <head><title>Model Catalog</title></head>
  <body>
    <main>
      <div class="models-grid">
        <article class="model-card">
          <h2 class="title"><a href="/models/alpha">Alpha 1</a></h2>
          <span class="price">$1.00</span>
        </article>
        <article class="model-card">
          <h2 class="title"><a href="/models/beta">Beta 2</a></h2>
          <span class="price">$2.00</span>
        </article>
        <article class="model-card">
          <h2 class="title"><a href="/models/gamma">Gamma 3</a></h2>
          <span class="price">$3.00</span>
        </article>
      </div>
    </main>
  </body>
</html>`;

    const thirdPartyUrl = 'https://cdn.other.example/meta/models';
    const announcementsUrl = 'https://catalog.example/api/v1/announcements';
    const filtersUrl = 'https://catalog.example/api/v1/provider-filters';
    const primaryUrl = 'https://catalog.example/api/v1/models';

    const thirdPartyItems = Array.from({ length: 120 }, (_, i) => ({
      name: `meta-item-${i}`,
      id: i,
    }));
    const announcementItems = Array.from({ length: 7 }, (_, i) => ({
      id: i,
      message: `Announcement ${i}`,
      variant: 'info',
    }));
    const filterItems = Array.from({ length: 80 }, (_, i) => ({
      name: `provider-${i}`,
      displayName: `Provider ${i}`,
    }));
    const primaryItems = Array.from({ length: 12 }, (_, i) => ({
      id: `m-${i}`,
      name: `Model ${i}`,
      provider: 'example',
      price: `$${i + 1}.00`,
      contextLength: 128000,
    }));

    expect(isNonPrimaryApiCandidate({ url: thirdPartyUrl })).toBe(true);
    expect(isNonPrimaryApiCandidate({ url: announcementsUrl })).toBe(true);
    expect(isNonPrimaryApiCandidate({ url: filtersUrl })).toBe(true);
    expect(isNonPrimaryApiCandidate({ url: primaryUrl })).toBe(false);
    expect(
      scoreCapturedApiForPromotion({ url: primaryUrl }, primaryItems.length, 5, pageUrl),
    ).toBeGreaterThan(
      scoreCapturedApiForPromotion({ url: thirdPartyUrl }, thirdPartyItems.length, 2, pageUrl),
    );
    expect(
      scoreCapturedApiForPromotion({ url: primaryUrl }, primaryItems.length, 5, pageUrl),
    ).toBeGreaterThan(
      scoreCapturedApiForPromotion({ url: filtersUrl }, filterItems.length, 2, pageUrl),
    );

    const makeJsonFetch = (responses: Record<string, unknown>): typeof fetch =>
      (async (input: string | URL | Request) => {
        const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (target in responses) {
          return new Response(JSON.stringify(responses[target]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('Not found', { status: 404 });
      }) as typeof fetch;

    const fakeLookup = async () => [{ address: '93.184.216.34', family: 4 }];

    const capturedAll: CapturedApiEndpoint[] = [
      { url: thirdPartyUrl, method: 'GET', statusCode: 200, contentType: 'application/json', itemCountHint: 120, itemsJsonPath: 'items' },
      { url: announcementsUrl, method: 'GET', statusCode: 200, contentType: 'application/json', itemCountHint: 7, itemsJsonPath: 'data' },
      { url: filtersUrl, method: 'GET', statusCode: 200, contentType: 'application/json', itemCountHint: 80, itemsJsonPath: 'data' },
      { url: primaryUrl, method: 'GET', statusCode: 200, contentType: 'application/json', itemCountHint: 12, itemsJsonPath: 'data' },
    ];

    const bp = await discoverSite({
      url: pageUrl,
      slug: 'rank-models-test',
      useHeadless: true,
      lookupImpl: fakeLookup as never,
      fetchImpl: makeJsonFetch({
        [thirdPartyUrl]: { items: thirdPartyItems },
        [announcementsUrl]: { data: announcementItems },
        [filtersUrl]: { data: filterItems },
        [primaryUrl]: { data: primaryItems },
      }),
      headlessAdapter: {
        fetchHtml: async () => ({
          html,
          finalUrl: pageUrl,
          statusCode: 200,
          capturedApis: capturedAll,
        }),
      },
    });

    const apiTools = bp.tools.filter((t) => t.sourceMode === 'json_api');
    expect(apiTools).toHaveLength(1);
    expect(apiTools[0].urlTemplate).toBe(primaryUrl);
    expect(apiTools[0].fallbackToolName).toBeDefined();
    expect(bp.capturedApis?.some((a) => a.url === thirdPartyUrl)).toBe(true);
    expect(bp.capturedApis?.some((a) => a.url === announcementsUrl)).toBe(true);
    expect(bp.capturedApis?.some((a) => a.url === filtersUrl)).toBe(true);

    const bpWidgetsOnly = await discoverSite({
      url: pageUrl,
      slug: 'widgets-only-test',
      useHeadless: true,
      lookupImpl: fakeLookup as never,
      fetchImpl: makeJsonFetch({
        [announcementsUrl]: { data: announcementItems },
        [filtersUrl]: { data: filterItems },
      }),
      headlessAdapter: {
        fetchHtml: async () => ({
          html,
          finalUrl: pageUrl,
          statusCode: 200,
          capturedApis: [
            { url: announcementsUrl, method: 'GET', statusCode: 200, contentType: 'application/json', itemCountHint: 7, itemsJsonPath: 'data' },
            { url: filtersUrl, method: 'GET', statusCode: 200, contentType: 'application/json', itemCountHint: 80, itemsJsonPath: 'data' },
          ],
        }),
      },
    });

    expect(bpWidgetsOnly.tools.some((t) => t.sourceMode === 'json_api')).toBe(false);
    expect(bpWidgetsOnly.tools.some((t) => t.kind === 'collection' && t.sourceMode !== 'json_api')).toBe(true);
    expect(bpWidgetsOnly.capturedApis?.every((a) => a.directHttpVerified === true)).toBe(true);
  });

  it('avoids bare div/span container selectors and unwraps bootstrap column wrappers to .card/.thumbnail', async () => {
    const $grid = cheerio.load(`<!doctype html>
<html>
  <body>
    <div class="col-lg-9">
      <div class="row">
        <div class="col-md-4 col-xl-4 col-lg-4">
          <div class="card thumbnail">
            <div class="product-wrapper card-body">
              <img class="img-fluid" src="/img/1.png" alt="Laptop 1" />
              <div class="caption">
                <h4 class="price">$999.99</h4>
                <h4><a href="/product/1" class="title">ThinkPad X1</a></h4>
                <p class="description">Ultralight business laptop</p>
              </div>
            </div>
          </div>
        </div>
        <div class="col-md-4 col-xl-4 col-lg-4">
          <div class="card thumbnail">
            <div class="product-wrapper card-body">
              <img class="img-fluid" src="/img/2.png" alt="Laptop 2" />
              <div class="caption">
                <h4 class="price">$649.00</h4>
                <h4><a href="/product/2" class="title">Pavilion 15</a></h4>
                <p class="description">Everyday home laptop</p>
              </div>
            </div>
          </div>
        </div>
        <div class="col-md-4 col-xl-4 col-lg-4">
          <div class="card thumbnail">
            <div class="product-wrapper card-body">
              <img class="img-fluid" src="/img/3.png" alt="Laptop 3" />
              <div class="caption">
                <h4 class="price">$1299.00</h4>
                <h4><a href="/product/3" class="title">Latitude Pro</a></h4>
                <p class="description">Enterprise workstation laptop</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="unrelated">noise</div>
    <div class="unrelated-two">more noise</div>
  </body>
</html>`);

    const cols = $grid('.col-md-4').toArray() as Element[];
    const colSelector = buildGroupSelector($grid, cols);
    expect(colSelector.primary).not.toBe('div');
    expect(colSelector.primary).toMatch(/col-md-4|row/);

    const $spans = cheerio.load(`<!doctype html>
<html>
  <body>
    <div class="meta-bar"><span>One</span><span>Two</span><span>Three</span></div>
    <span class="badge">extra</span>
  </body>
</html>`);
    const spans = $spans('.meta-bar > span').toArray() as Element[];
    const spanSelector = buildGroupSelector($spans, spans);
    expect(spanSelector.primary).not.toBe('span');

    const wsHtml = $grid.html();
    const bp = await discoverSite({
      url: 'https://shop.example/allinone',
      slug: 'bootstrap-grid-test',
      lookupImpl: (async () => [{ address: '93.184.216.34', family: 4 }]) as never,
      fetchImpl: (async () =>
        new Response(wsHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })) as typeof fetch,
    });
    const listTool = bp.tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.containerSelector).not.toBe('div');
    expect(listTool?.containerSelector).toMatch(/^\.(?:card|thumbnail)$/);
    expect(listTool?.baselineSampleCount).toBe(3);

    const arxWrappedHtml = `<!doctype html>
<html>
  <head><title>cs.AI recent</title></head>
  <body>
    <div class="flex-wrap-footer">
      <main>
        <div id="dlpage">
          <dl id="articles">
            <dt><a href="/abs/2612.00001">arXiv:2612.00001</a></dt>
            <dd>
              <div class="meta">
                <div class="list-title"><span class="descriptor">Title:</span> Paper Alpha</div>
                <div class="list-authors"><a href="/a/1">Alice A</a></div>
                <div class="list-subjects">Artificial Intelligence (cs.AI)</div>
              </div>
            </dd>
            <dt><a href="/abs/2612.00002">arXiv:2612.00002</a></dt>
            <dd>
              <div class="meta">
                <div class="list-title"><span class="descriptor">Title:</span> Paper Beta</div>
                <div class="list-authors"><a href="/a/2">Bob B</a></div>
                <div class="list-subjects">Machine Learning (cs.LG)</div>
              </div>
            </dd>
            <dt><a href="/abs/2612.00003">arXiv:2612.00003</a></dt>
            <dd>
              <div class="meta">
                <div class="list-title"><span class="descriptor">Title:</span> Paper Gamma</div>
                <div class="list-authors"><a href="/a/3">Carol C</a></div>
                <div class="list-subjects">Robotics (cs.RO)</div>
              </div>
            </dd>
          </dl>
        </div>
      </main>
      <footer><a href="/about">About</a></footer>
    </div>
  </body>
</html>`;
    const arxBp = await discoverSite({
      url: 'https://arxiv.example/list/cs.AI/recent',
      slug: 'arxiv-wrapper-test',
      lookupImpl: (async () => [{ address: '93.184.216.34', family: 4 }]) as never,
      fetchImpl: (async () =>
        new Response(arxWrappedHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })) as typeof fetch,
    });
    const arxTool = arxBp.tools.find((t) => t.kind === 'collection');
    expect(arxTool).toBeDefined();
    expect(arxTool?.containerSelector).toBe('#articles > dt');
    expect(arxTool?.baselineSampleCount).toBe(3);
  });

  it('discovers nested anchor cards across multi-section hubs and extracts self href via :scope', async () => {
    const sections = ['Product updates', 'Best practices', 'Perspectives', 'Insights', 'Enterprise', 'All articles'];
    const sectionsHtml = sections
      .map(
        (heading, sIdx) => `
      <section class="index-section">
        <h2>${heading}</h2>
        <div class="resources-grid">
          ${Array.from({ length: 4 }, (_, cIdx) => {
            const num = sIdx * 4 + cIdx + 1;
            return `<a class="ResourceCard__card" href="/resources/articles/article-${num}">
              <span class="badge">Article</span>
              <span class="date">Dec ${Math.min(28, num)}, 2026</span>
              <h3>Article Title Number ${num}</h3>
              <p>Summary description for article number ${num} in ${heading}.</p>
            </a>`;
          }).join('\n')}
        </div>
      </section>`,
      )
      .join('\n');

    const hubHtml = `<!doctype html>
<html>
  <head><title>Articles</title></head>
  <body>
    <main>
      <div class="ResourcesIndex__groups">
        ${sectionsHtml}
      </div>
    </main>
  </body>
</html>`;

    const hubServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(hubHtml);
    });
    let hubBaseUrl = '';
    await new Promise<void>((resolve) => {
      hubServer.listen(0, '127.0.0.1', () => {
        const addr = hubServer.address();
        if (addr && typeof addr === 'object') {
          hubBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    try {
      const hubUrl = `${hubBaseUrl}/resources/articles`;
      const bp = await discoverSite({
        url: hubUrl,
        slug: 'anchor-hub-test',
        allowLocalhost: true,
      });

      const listTool = bp.tools.find((t) => t.kind === 'collection');
      expect(listTool).toBeDefined();
      expect(listTool?.containerSelector).not.toContain('section');
      const urlField = listTool?.fields.find((f) => f.name === 'url');
      expect(urlField).toBeDefined();
      expect(urlField?.selector).toBe(':scope');
      expect(urlField?.attribute).toBe('href');

      const exec = (await executeTool({
        blueprint: bp,
        toolName: listTool!.name,
        allowLocalhost: true,
      })) as ExecutionResult<Array<Record<string, unknown>>>;
      expect(exec.ok).toBe(true);
      expect(exec.itemCount).toBe(24);
      expect(exec.data[0]?.title).toBe('Article Title Number 1');
      expect(exec.data[0]?.url).toBe(`${hubBaseUrl}/resources/articles/article-1`);
      expect(Object.values(exec.data[0] ?? {}).join(' ')).toContain(
        'Summary description for article number 1',
      );
    } finally {
      await new Promise<void>((resolve) => hubServer.close(() => resolve()));
    }
  });

  it('deduplicates repeated cross-section cards by URL unless dedupe is false', async () => {
    const dupHtml = `<!doctype html>
<html>
  <head><title>Featured Articles</title></head>
  <body>
    <main>
      <div class="grid">
        <a class="card" href="/articles/alpha">
          <h3>Alpha Launch</h3>
          <p>First announcement summary text.</p>
        </a>
        <a class="card" href="/articles/beta">
          <h3>Beta Guide</h3>
          <p>Second guide summary text.</p>
        </a>
        <a class="card" href="/articles/alpha">
          <h3>Alpha Launch</h3>
          <p>First announcement summary text.</p>
        </a>
        <a class="card" href="/articles/gamma">
          <h3>Gamma Deep Dive</h3>
          <p>Third deep dive summary text.</p>
        </a>
      </div>
    </main>
  </body>
</html>`;

    const dupServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(dupHtml);
    });
    let dupBaseUrl = '';
    await new Promise<void>((resolve) => {
      dupServer.listen(0, '127.0.0.1', () => {
        const addr = dupServer.address();
        if (addr && typeof addr === 'object') {
          dupBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    try {
      const bp = await discoverSite({
        url: `${dupBaseUrl}/articles`,
        slug: 'dedupe-test',
        allowLocalhost: true,
      });
      const listTool = bp.tools.find((t) => t.kind === 'collection');
      expect(listTool).toBeDefined();

      const deduped = (await executeTool({
        blueprint: bp,
        toolName: listTool!.name,
        allowLocalhost: true,
      })) as ExecutionResult<Array<Record<string, unknown>>>;
      expect(deduped.ok).toBe(true);
      expect(deduped.itemCount).toBe(3);

      const raw = (await executeTool({
        blueprint: bp,
        toolName: listTool!.name,
        params: { dedupe: false },
        allowLocalhost: true,
      })) as ExecutionResult<Array<Record<string, unknown>>>;
      expect(raw.ok).toBe(true);
      expect(raw.itemCount).toBe(4);
    } finally {
      await new Promise<void>((resolve) => dupServer.close(() => resolve()));
    }
  });

  it('descends past classless section wrappers to repeating child items and discovers button/listitem cards', async () => {
    const classlessHtml = `<!doctype html>
<html>
  <head><title>Plain Sections</title></head>
  <body>
    <main>
      <div>
        <section>
          <div>
            <div>
              <h3>First Item Heading</h3>
              <p>Concise summary sentence for the first item.</p>
              <a href="/item/1">Read item one</a>
            </div>
            <div>
              <h3>Second Item Heading</h3>
              <p>Concise summary sentence for the second item.</p>
              <a href="/item/2">Read item two</a>
            </div>
          </div>
        </section>
        <section>
          <div>
            <div>
              <h3>Third Item Heading</h3>
              <p>Concise summary sentence for the third item.</p>
              <a href="/item/3">Read item three</a>
            </div>
            <div>
              <h3>Fourth Item Heading</h3>
              <p>Concise summary sentence for the fourth item.</p>
              <a href="/item/4">Read item four</a>
            </div>
          </div>
        </section>
      </div>
    </main>
  </body>
</html>`;

    const buttonCardsHtml = `<!doctype html>
<html>
  <head><title>Interactive Cards</title></head>
  <body>
    <main>
      <div class="catalog-grid">
        <button type="button" class="tile">
          <h3>Starter Plan</h3>
          <p>For small teams getting started fast.</p>
        </button>
        <button type="button" class="tile">
          <h3>Pro Plan</h3>
          <p>For growing teams shipping every day.</p>
        </button>
        <button type="button" class="tile">
          <h3>Enterprise Plan</h3>
          <p>For organizations needing SSO and SLAs.</p>
        </button>
      </div>
    </main>
  </body>
</html>`;

    const roleListHtml = `<!doctype html>
<html>
  <head><title>Role List</title></head>
  <body>
    <main>
      <div role="list">
        <div role="listitem">
          <h3>Release Notes 1.0</h3>
          <p>Initial public release with core features.</p>
        </div>
        <div role="listitem">
          <h3>Release Notes 1.1</h3>
          <p>Improved speed and reliability across browsers.</p>
        </div>
        <div role="listitem">
          <h3>Release Notes 1.2</h3>
          <p>Added new diagnostics and export options.</p>
        </div>
      </div>
    </main>
  </body>
</html>`;

    const fakeLookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as never;
    const makeHtmlFetch = (body: string) =>
      (async () =>
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })) as typeof fetch;

    const classlessBp = await discoverSite({
      url: 'https://plain.example/list',
      slug: 'classless-descent',
      lookupImpl: fakeLookup,
      fetchImpl: makeHtmlFetch(classlessHtml),
    });
    const classlessTool = classlessBp.tools.find((t) => t.kind === 'collection');
    expect(classlessTool).toBeDefined();
    expect(classlessTool?.containerSelector).not.toMatch(/^section$|> section$/);
    expect(classlessTool?.containerSelector).toContain('div > div');
    expect(classlessTool?.baselineSampleCount).toBeGreaterThanOrEqual(2);

    const buttonBp = await discoverSite({
      url: 'https://buttons.example/plans',
      slug: 'button-cards',
      lookupImpl: fakeLookup,
      fetchImpl: makeHtmlFetch(buttonCardsHtml),
    });
    const buttonTool = buttonBp.tools.find((t) => t.kind === 'collection');
    expect(buttonTool).toBeDefined();
    expect(buttonTool?.baselineSampleCount).toBe(3);
    expect(buttonTool?.containerSelector).toMatch(/button|\.tile/);

    const roleBp = await discoverSite({
      url: 'https://roles.example/releases',
      slug: 'role-list',
      lookupImpl: fakeLookup,
      fetchImpl: makeHtmlFetch(roleListHtml),
    });
    const roleTool = roleBp.tools.find((t) => t.kind === 'collection');
    expect(roleTool).toBeDefined();
    expect(roleTool?.baselineSampleCount).toBe(3);
  });

  it('strips mid-string CSS Module hashes into deploy-proof attribute selectors', async () => {
    const cls = 'ResourcesIndex-module-scss-module__IJLdoW__grid';
    expect(isHashedClass(cls)).toBe(true);
    expect(extractCssModuleParts(cls)).toEqual({
      prefix: 'ResourcesIndex-module-scss-module__',
      suffix: '__grid',
    });
    expect(stripHashedSuffix(cls)).toBe('ResourcesIndex-module-scss-module__grid');

    const html = `<!doctype html>
<html>
  <head><title>CSS Module Hub</title></head>
  <body>
    <main>
      <div class="ResourcesIndex-module-scss-module__IJLdoW__grid">
        <a class="ResourceCard-module-scss-module__q33Tuq__card" href="/a/1">
          <h3 class="ResourceCard-module-scss-module__q33Tuq__title">One</h3>
          <p class="ResourceCard-module-scss-module__q33Tuq__excerpt">First article summary.</p>
        </a>
        <a class="ResourceCard-module-scss-module__q33Tuq__card" href="/a/2">
          <h3 class="ResourceCard-module-scss-module__q33Tuq__title">Two</h3>
          <p class="ResourceCard-module-scss-module__q33Tuq__excerpt">Second article summary.</p>
        </a>
        <a class="ResourceCard-module-scss-module__q33Tuq__card" href="/a/3">
          <h3 class="ResourceCard-module-scss-module__q33Tuq__title">Three</h3>
          <p class="ResourceCard-module-scss-module__q33Tuq__excerpt">Third article summary.</p>
        </a>
      </div>
    </main>
  </body>
</html>`;

    const bp = await discoverSite({
      url: 'https://modules.example/resources',
      slug: 'css-module-test',
      lookupImpl: (async () => [{ address: '93.184.216.34', family: 4 }]) as never,
      fetchImpl: (async () =>
        new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })) as typeof fetch,
    });

    const listTool = bp.tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.containerSelector).not.toContain('IJLdoW');
    expect(listTool?.containerSelector).not.toContain('q33Tuq');
    expect(listTool?.containerSelector).toContain('[class*="');
    for (const field of listTool?.fields ?? []) {
      expect(field.selector).not.toContain('q33Tuq');
    }
  });

  it('preserves distinct cards sharing a CTA URL while deduplicating identical url+title rows', () => {
    const pricing = dedupeCollectionItems([
      { title: 'Starter', price: '$10', url: 'https://example.com/signup' },
      { title: 'Pro', price: '$30', url: 'https://example.com/signup' },
      { title: 'Enterprise', price: '$99', url: 'https://example.com/signup' },
    ]);
    expect(pricing).toHaveLength(3);

    const articles = dedupeCollectionItems([
      { title: 'Opus 5.6', url: 'https://example.com/opus' },
      { title: 'Sonnet 5.6', url: 'https://example.com/sonnet' },
      { title: 'Opus 5.6', url: 'https://example.com/opus' },
    ]);
    expect(articles).toHaveLength(2);
  });

  it('returns bot_blocked without healing or mutating blueprints on anti-bot challenge pages', async () => {
    const cfHtml = `<!doctype html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/_cf_chl_opt"></script><div class="cf-browser-verification">Checking your browser</div></body></html>`;
    expect(isBotChallengePage(403, cfHtml)).toBe(true);
    expect(isBotChallengePage(200, '<html><body><p>Normal blog post mentioning cf-turnstile</p>' + 'x'.repeat(70000) + '</body></html>')).toBe(false);

    let mode: 'ok' | 'cf' = 'ok';
    const okHtml = `<!doctype html><html><head><title>Shop</title></head><body><main><div class="grid"><article class="card"><h3>Item 1</h3><a href="/1">One</a></article><article class="card"><h3>Item 2</h3><a href="/2">Two</a></article></div></main></body></html>`;
    const challengeServer = http.createServer((_req, res) => {
      if (mode === 'cf') {
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
        res.end(cfHtml);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(okHtml);
    });
    let challengeBaseUrl = '';
    await new Promise<void>((resolve) => {
      challengeServer.listen(0, '127.0.0.1', () => {
        const addr = challengeServer.address();
        if (addr && typeof addr === 'object') {
          challengeBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    try {
      const bp = await discoverSite({
        url: `${challengeBaseUrl}/items`,
        slug: 'bot-challenge-test',
        allowLocalhost: true,
      });
      const listTool = bp.tools.find((t) => t.kind === 'collection');
      expect(listTool).toBeDefined();

      mode = 'cf';
      const res = await executeTool({
        blueprint: bp,
        toolName: listTool!.name,
        allowLocalhost: true,
        autoHeal: true,
      });
      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe('bot_blocked');
      expect(res.healed).toBe(false);
      expect(res.blueprintVersion).toBe(bp.version);
    } finally {
      await new Promise<void>((resolve) => challengeServer.close(() => resolve()));
    }
  });
});
