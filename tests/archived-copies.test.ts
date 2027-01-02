import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archivedPairs } from '../scripts/benchmark-repair-archive.js';
import { madePairs } from '../scripts/benchmark-repair-pages.js';
import { runPair } from '../scripts/benchmark-repair-run.js';
import { runArchived } from '../src/server/archive/archivedRun.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import type { FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';

const execFileAsync = promisify(execFile);

const requests: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
let archivedHtml: string | undefined;
let baseUrl = '';
let server: http.Server;

const listen = async (handler?: http.RequestListener): Promise<http.Server> => {
  const started = http.createServer(handler);
  await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
  return started;
};
const addressOf = (started: http.Server) => `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
const close = (started: http.Server) => new Promise((resolve) => started.close(resolve));

const stories = [1, 2, 3].map((n) => `<article class="story"><h2><a href="/p/${n}">Title ${n}</a></h2></article>`).join('');

beforeAll(async () => {
  server = await listen((req, res) => {
    const address = req.url ?? '';
    requests.push({ url: address, headers: req.headers });
    const parsed = new URL(address, 'http://x');
    if (parsed.pathname === '/wayback/available') {
      const asked = parsed.searchParams.get('url') ?? '';
      const closest = { available: true, status: '200', timestamp: `${parsed.searchParams.get('timestamp')}120000` };
      res.end(JSON.stringify({ archived_snapshots: asked.includes('missing') ? {} : { closest } }));
    } else if (address.startsWith('/web/') && address.includes('moved')) {
      res.writeHead(302, { location: '/web/20240101000000id_/https://shop.example/products' }).end();
    } else if (address.startsWith('/web/') && address.includes('cut')) {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '1000' });
      res.write('<html>', () => res.socket?.destroy());
    } else if (address.startsWith('/web/') && address.includes('away')) {
      res.writeHead(302, { location: `http://localhost:${(server.address() as AddressInfo).port}/live` }).end();
    } else {
      res.writeHead(200, { 'content-type': 'text/html' });
      if (address.includes('/web/19990101')) res.end('<html><body><p>Under construction, come back later.</p></body></html>');
      else if (archivedHtml && address.endsWith('https://shop.example/products')) res.end(archivedHtml);
      else res.end(`<html><body>${stories}</body></html>`);
    }
  });
  baseUrl = addressOf(server);
});

afterAll(() => close(server));

const fingerprint: FieldRecipe['fingerprint'] = {
  valueType: 'text',
  lengthMin: 1,
  lengthMax: 80,
  lengthAvg: 10,
  semanticTokens: [],
  preferredTags: [],
  attributeHints: [],
  structuralDepth: 1,
  sampleValues: [],
};
const title: FieldRecipe = {
  name: 'title',
  description: '',
  strategy: 'css',
  selector: 'h2 a',
  fallbackSelectors: [],
  valueType: 'text',
  required: true,
  fingerprint,
};

function site(tool: Partial<ToolSpec> = {}, rest: Partial<SiteBlueprint> = {}): SiteBlueprint {
  return {
    id: 's1',
    slug: 'shop',
    name: 'Shop',
    url: 'https://shop.example/products',
    origin: 'https://shop.example',
    description: '',
    status: 'healthy',
    version: 1,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    headers: { 'x-site': 'abc' },
    tools: [
      {
        id: 't1',
        name: 'list',
        description: '',
        kind: 'collection',
        method: 'GET',
        urlTemplate: 'https://shop.example/products',
        containerSelector: 'article.story',
        params: [],
        fields: [title, { ...title, name: 'url', attribute: 'href', valueType: 'url' }],
        cacheTtlSeconds: 60,
        ...tool,
      },
    ],
    ...rest,
  };
}

const run = (blueprint = site(), date = '2025-03-01', params: Record<string, unknown> = {}) =>
  runArchived(blueprint, 'list', params, date, { baseUrl });

describe('running a tool on an archived copy', () => {
  it('reads the copy nearest the date, with links to the original site', async () => {
    const result = await run();
    expect(result).toMatchObject({
      ok: true,
      url: 'https://shop.example/products',
      itemCount: 3,
      archived: { date: '2025-03-01', address: `${baseUrl}/web/20250301120000id_/https://shop.example/products` },
    });
    expect((result.data as unknown[])[0]).toEqual({ title: 'Title 1', url: 'https://shop.example/p/1' });
  });

  it('gives the amount and currency of a price in the copy', async () => {
    archivedHtml = '<html><body><article class="story"><h2><a href="/p/1">Lamp</a></h2><b>12,99 €</b></article></body></html>';
    const price: FieldRecipe = { ...title, name: 'price', selector: 'b', valueType: 'price' };
    const result = await run(site({ fields: [title, price] }));
    archivedHtml = undefined;
    expect(result.data).toEqual([{ title: 'Lamp', price: '12,99 €', price_amount: 12.99, price_currency: 'EUR' }]);
  });

  it('says that only the first page was read when more were asked for', async () => {
    const paged = site({ paginationSelector: 'a.next' });
    const reason = 'Only the first page was read, because further pages are not read from an archived copy.';
    expect((await run(paged, '2025-03-01', { maxPages: 3 })).trust!.reasons).toContain(reason);
    expect((await run(paged)).trust!.reasons).not.toContain(reason);
  });

  it("sends the archive nothing of the site's and an honest user agent", async () => {
    await run();
    expect(requests.length).toBeGreaterThan(0);
    for (const { headers } of requests) {
      expect(headers['x-site']).toBeUndefined();
      expect(headers.cookie).toBeUndefined();
      expect(headers.authorization).toBeUndefined();
      expect(headers['user-agent']).toMatch(/^unlatch\//);
    }
  });

  it('names the date of the copy it was redirected to', async () => {
    const result = await run(site({ urlTemplate: 'https://shop.example/moved' }));
    expect(result.archived.date).toBe('2024-01-01');
  });

  it('does not follow the archive to another site', async () => {
    await expect(run(site({ urlTemplate: 'https://shop.example/away' }))).rejects.toThrow(/another site/);
    expect(requests.map(({ url }) => url)).not.toContain('/live');
  });

  it('says when there is no copy', async () => {
    await expect(run(site({ urlTemplate: 'https://shop.example/missing' }))).rejects.toThrow(
      'The archive has no copy of https://shop.example/missing.',
    );
  });

  it('says when the tool cannot read the old page', async () => {
    const result = await run(site(), '1999-01-01');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^The tool could not read the copy of 1999-01-01: /);
  });

  it('doubts an empty search of an old page', async () => {
    const search = site({ kind: 'search', params: [{ name: 'query', type: 'string', description: '', required: false, in: 'query' }] });
    expect(await run(search, '1999-01-01', { query: 'lamp' })).toMatchObject({ ok: true, data: [], unreadPage: true });
  });

  it.each<[string, Partial<ToolSpec>, Partial<SiteBlueprint>, Record<string, unknown>, RegExp]>([
    ['a tool that changes the site', { kind: 'action' }, {}, {}, /changes the site/],
    ['a JSON API tool', { sourceMode: 'json_api' }, {}, {}, /reads a JSON API/],
    ['a site that needs a login', {}, { requiresAuth: true }, {}, /needs a login/],
    ['a site that needs a browser', {}, { useHeadless: true }, {}, /needs a browser/],
    ['a detail lookup by query', { kind: 'detail' }, {}, { query: 'x' }, /give "url"/],
    ['a local address', { urlTemplate: 'http://127.0.0.1:9/x' }, {}, {}, /holds only public web pages/],
  ])('refuses %s without asking the archive', async (_what, tool, rest, params, message) => {
    const asked = requests.length;
    await expect(run(site(tool, rest), '2025-03-01', params)).rejects.toThrow(message);
    expect(requests.length).toBe(asked);
  });

  it('says when the archive cannot be reached', async () => {
    const gone = await listen();
    const goneUrl = addressOf(gone);
    await close(gone);
    await expect(runArchived(site(), 'list', {}, '2025-03-01', { baseUrl: goneUrl })).rejects.toThrow(
      /could not be reached/,
    );
  });

  it('says the archive cannot be reached when its answer breaks off', async () => {
    await expect(run(site({ urlTemplate: 'https://shop.example/cut' }))).rejects.toThrow(/could not be reached/);
  });

  it('runs from the command line and changes nothing saved', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unlatch-archive-'));
    await createBlueprintStore(dir).saveSite(site());
    const saved = await fs.readFile(path.join(dir, 'sites.json'), 'utf8');
    const cli = (...args: string[]) =>
      execFileAsync(process.execPath, [path.resolve('dist/cli/index.js'), 'invoke', ...args], {
        env: { ...process.env, UNLATCH_ARCHIVE_URL: baseUrl },
      });

    const { stdout } = await cli('shop', 'list', '--at', '2025-03-01', '--data-dir', dir);
    expect(JSON.parse(stdout).archived.date).toBe('2025-03-01');
    expect(await fs.readFile(path.join(dir, 'sites.json'), 'utf8')).toBe(saved);
    await expect(cli('shop', 'list', '--at', '2025-02-30', '--data-dir', dir)).rejects.toMatchObject({
      stderr: expect.stringContaining('--at needs a date like 2025-03-01.'),
    });
    expect((await cli('--help')).stdout).toContain('--at <YYYY-MM-DD>');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('gives the repair benchmark pairs of archived copies', async () => {
    const made = madePairs()[0];
    const entry = {
      page: 'old shop',
      url: made.url,
      before: '2023-01-01',
      after: '2025-01-01',
      truthBefore: made.truthBefore,
      truthAfter: made.truthBefore,
    };
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unlatch-pairs-'));
    const file = path.join(dir, 'pairs.json');
    await fs.writeFile(file, JSON.stringify([entry]));
    archivedHtml = made.before;
    const pairs = await archivedPairs(file, { baseUrl });
    archivedHtml = undefined;
    expect(pairs).toHaveLength(1);
    expect(pairs[0].change).toBe('archived copy of 2023-01-01 to 2025-01-01');
    expect(await runPair(pairs[0])).toMatchObject({ outcome: 'fine' });

    const asked = requests.length;
    expect(await archivedPairs(file, { baseUrl }, (label) => label.startsWith('other shop'))).toEqual([]);
    expect(requests.length).toBe(asked);

    await fs.writeFile(file, JSON.stringify([{ ...entry, truthAfter: undefined }]));
    await expect(archivedPairs(file, { baseUrl })).rejects.toThrow(/entry 1 needs/);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
