import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecutionResult, SiteBlueprint } from '../src/shared/types.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { closeHeadlessBrowser } from '../src/server/discovery/fetcher.js';
import { executeTool } from '../src/server/healing/healingEngine.js';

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

  it('discovers dl > dd academic preprint lists and ignores .paging containers', async () => {
    const arxivBp = await discoverSite({
      url: `${baseUrl}/arxiv-dl`,
      slug: 'arxiv-dl',
      allowLocalhost: true,
    });
    const listTool = arxivBp.tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.containerSelector).toContain('dd');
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
});
