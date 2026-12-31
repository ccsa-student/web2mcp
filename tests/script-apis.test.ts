import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import { addSuggestions } from '../src/server/discovery/apiPatterns.js';
import { addPublished } from '../src/server/discovery/publishedSources.js';
import { suggestApis } from '../src/server/discovery/scriptApis.js';
import { readSiteScripts } from '../src/server/discovery/scriptFiles.js';
import { readScript } from '../src/server/discovery/scriptReader.js';
import { scanScript } from '../src/server/discovery/scriptScanner.js';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { createSessionVault, type SessionVault } from '../src/server/store/sessionVault.js';
import { siteBlueprintSchema } from '../src/shared/schemas.js';
import type { CapturedApiEndpoint, SiteBlueprint, SiteBranch } from '../src/shared/types.js';

const OWN = 'https://own.test';

const known = (path: string, change: Partial<CapturedApiEndpoint> = {}): CapturedApiEndpoint => ({
  url: OWN + path,
  method: 'GET',
  statusCode: 200,
  contentType: 'application/json',
  ...change,
});
const suggest = (source: string, capturedApis: CapturedApiEndpoint[] = []) =>
  suggestApis([readScript(source)], { url: `${OWN}/`, capturedApis });
const pathsOf = (source: string, capturedApis?: CapturedApiEndpoint[]) =>
  suggest(source, capturedApis).apis.map(({ url }) => url.replace(OWN, ''));
const stringsOf = (source: string) =>
  scanScript(source).filter(({ kind }) => kind === 'string').map(({ text }) => text);
const callOf = (source: string) => readScript(source).calls[0];

describe('Reading scripts', () => {
  it('reads strings, templates and comments', () => {
    expect(stringsOf(String.raw`'a'+"\x2fb"+'\u0063\u{64}\'\n'`)).toEqual(['a', '/b', "cd'\n"]);
    expect(stringsOf('`x${`y${z}`}w`')).toEqual(expect.arrayContaining(['x', 'y', 'w']));
    expect(stringsOf('`a${{ b: "}" }.b}c`')).toEqual(['a', '}', 'c']);
    expect(pathsOf('// "/api/old"\n/* fetch("/api/older") */ fetch("/api/new")')).toEqual(['/api/new']);
    expect(pathsOf('var a = "open\nfetch("/api/next-line")')).toEqual(['/api/next-line']);
  });

  it('tells a regular expression from a division', () => {
    expect(pathsOf('if (a) /"/.test(b); fetch("/api/ok")')).toEqual(['/api/ok']);
    expect(pathsOf('a = b / c; fetch("/api/x") / 2')).toEqual(['/api/x']);
    expect(pathsOf('a = i++ / 2; fetch("/api/x"); b = 1 / 2')).toEqual(['/api/x']);
    expect(pathsOf('a = (b + c) / 2; fetch("/api/x"); b = 1 / 2')).toEqual(['/api/x']);
    expect(pathsOf(String.raw`s.replace(/\/api\/x/g, "")`)).toEqual([]);
    expect(pathsOf(String.raw`t = /["'/]/; fetch("/api/ok")`)).toEqual(['/api/ok']);
  });

  it.each([
    ['fetch("/api/items")', 'GET', true],
    ['fetch("/api/items", { method: "PUT" })', 'PUT', true],
    ['fetch("/api/items", { headers: { method: "PUT" } })', 'GET', true],
    ['fetch("/api/items", options)', undefined, true],
    ['fetch("/api/items", { ...options })', undefined, true],
    ['fetch("/api/items", { method: verb })', undefined, true],
    ['http.get("/api/items")', 'GET', true],
    ['(0, x.default.get)("/api/items")', 'GET', true],
    ['$.getJSON("/api/items", done)', 'GET', true],
    ['http.Post("/api/items")', 'POST', true],
    ['http.delete("/api/items")', 'DELETE', true],
    ['x.open("GET", "/api/items")', 'GET', true],
    ['axios({ method: "post", url: "/api/items" })', 'POST', true],
    ['$.ajax({ url: "/api/items", data: { method: "put" }, type: "GET" })', 'GET', true],
    ['axios({ url: "/api/items" })', undefined, false],
    ['send("/api/items", { method: "PUT" })', 'PUT', true],
    ['load("/api/items")', undefined, false],
    ['get("/api/items")', undefined, false],
    ['var a = "/api/items"', undefined, false],
  ])('works out the method: %s', (source, method, request) => {
    const { calls } = readScript(source);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ address: '/api/items', request });
    expect(calls[0].kind === 'text').toBe(source.startsWith('var'));
    expect(calls[0].method).toBe(method);
  });

  it.each([
    ['fetch(`/api/items/${id}`)', '/api/items/{id}'],
    ['fetch("/api/items/" + id)', '/api/items/{id}'],
    ['fetch("/api/items/".concat(id))', '/api/items/{id}'],
    ['fetch("/api/items/{petId}")', '/api/items/{id}'],
    ['fetch("/api/items/:petId/toys")', '/api/items/{id}/toys'],
    ['fetch(`/api/list${q ? "?q=" + q : ""}`)', '/api/list'],
    ['fetch("/api/list" + (q ? "?q=" + q : ""))', '/api/list'],
    ['fetch("/api/list".concat(q ? "?q=" + q : ""))', '/api/list'],
    ['t.get("/api/users/".concat(n, "/posts"))', '/api/users/{id}/posts'],
    ['const API_ROOT = "/api/v2"; fetch(API_ROOT + "/things")', '/api/v2/things'],
    ['const API_ROOT = "/api/v2"; fetch(`${API_ROOT}/things`)', '/api/v2/things'],
    ['const API_ROOT = "/api/v2"; fetch("".concat(API_ROOT, "/things"))', '/api/v2/things'],
    ['const API_ROOT = "/api/v2"; fetch(API_ROOT.concat("/things"))', '/api/v2/things'],
    ['fetch(root() + "/api/things")', '/api/things'],
    ['const address = root + "/api/things"', '/api/things'],
    ['fetch(ok ? "/api/yes" : "/api/yes")', '/api/yes'],
    ['fetch(`/api/items/${id}.json`)', '/api/items/{id}.json'],
    ['fetch("/api/items/")', '/api/items/'],
    ['fetch("https://api.own.test/v1/items")', 'https://api.own.test/v1/items'],
  ])('turns joined strings into patterns: %s', (source, path) => {
    expect(pathsOf(source)).toEqual([path]);
  });

  it.each([
    '/api/account/billing',
    '/api/user/dashboard',
    '/api/search/suggestions',
    '/api/i18n/en',
    '/api/top10',
    '/api/covid19',
    '/api/oauth2/scopes',
  ])('keeps written-out words: %s', (address) => {
    expect(pathsOf(`fetch("${address}")`)).toEqual([address]);
    expect(pathsOf(`fetch("${address}")`, [known(address.replace(/\w+$/, '{id}'))])).toEqual([address]);
  });

  it.each(['7', '2024', '2024-01-05', 'order-123456', '0b9f7c1e-1c1a-4a57-9c0e-3f1f5a0b7c11', 'zqm1x2y3z4w5v6u', 'ab12cd34'])('replaces numbers and IDs: %s', (id) => {
    expect(pathsOf(`fetch("/api/things/${id}/parts")`)).toEqual(['/api/things/{id}/parts']);
  });

  it('keeps written-out siblings apart', () => {
    const paths = ['billing', 'plans', 'usage'].map((name) => `/api/account/${name}`);
    expect(pathsOf(paths.map((address) => `fetch("${address}");`).join('')).sort()).toEqual(paths);
  });

  it.each([
    ['fetch("//api.own.test/v1/items")', 'https://api.own.test/v1/items'],
    ['fetch("api/items")', '/api/items'],
    ['fetch("./api/items/" + id)', '/api/items/{id}'],
    ['c.get("api/items")', '/api/items'],
    ['c.request({ path: "/pets/{petId}", method: "GET" })', '/pets/{id}'],
  ])('resolves other ways to write an address: %s', (source, address) => {
    expect(pathsOf(source)).toEqual([address]);
  });

  it('resolves relative addresses against the page', () => {
    const { apis } = suggestApis([readScript('fetch("api/items")')], { url: `${OWN}/shop/home` });
    expect(apis.map(({ url }) => url)).toEqual([`${OWN}/shop/api/items`]);
  });

  it('keeps only real calls from private pages', () => {
    const source = `window.s = { url: "/api/a", baseUrl: "/space", list: ["GET", "/api/b"], team: "jane" };
      c.request({ url: "/api/c", method: "GET" }); boot("/api/d"); "/api/e";
      fetch("/api/f"); c.get("/api/g"); x.open("GET", "/api/h"); fetch("/api/teams/" + team); fetch("/api/account/jane")`;
    const { calls, bases } = readScript(source, true);
    expect(calls.map(({ address }) => address)).toEqual(['/api/f', '/api/g', '/api/h', '/api/teams/{x}', '/api/account/jane']);
    expect(bases).toEqual([]);
    const { apis } = suggestApis([readScript(source, true)], { url: `${OWN}/` });
    expect(JSON.stringify(apis)).not.toMatch(/jane|space/);
  });

  it('keeps names out of addresses in private pages', () => {
    const inline = readScript('fetch("/api/jane/items"); fetch("/api/v1/items/7"); fetch("/api/orders?by=jane")', true);
    const publicFile = readScript('fetch("/api/items")');
    const pathsIn = (findings: ReturnType<typeof readScript>[], capturedApis: CapturedApiEndpoint[] = []) =>
      suggestApis(findings, { url: `${OWN}/`, capturedApis }).apis.map(({ url }) => url.replace(OWN, ''));
    expect(pathsIn([inline])).toEqual([]);
    expect(pathsIn([inline, publicFile])).toEqual(['/api/items', '/api/v1/items/{id}']);
    expect(pathsIn([inline], [known('/api/orders/list')])).toEqual(['/api/orders']);
    expect(JSON.stringify(suggestApis([inline], { url: `${OWN}/`, capturedApis: [known('/api/orders/list')] }))).not.toContain('jane');
  });

  it('gives placeholders no example value', () => {
    for (const source of ['fetch(`/api/a/${x}/b/${y}`)', 'fetch("/api/a/7/b/8")']) {
      const [api] = suggest(source).apis;
      expect(api).toMatchObject({
        url: `${OWN}/api/a/{id}/b/{id2}`,
        source: 'script',
        statusCode: 0,
        itemsJsonPath: '$',
        params: [
          { name: 'id', in: 'path', required: true },
          { name: 'id2', in: 'path', required: true },
        ],
      });
      expect(api.params!.some((param) => 'defaultValue' in param)).toBe(false);
    }
  });

  it('requires a query name only where every call sends it', () => {
    const always = suggest('fetch("/api/items?page=" + p + "&query=" + q)').apis[0];
    expect(always).toMatchObject({
      url: `${OWN}/api/items`,
      params: [
        { name: 'page', required: true },
        { name: 'query', required: true },
      ],
    });
    const sometimes = suggest('fetch("/api/items?shop=" + s); fetch("/api/items")').apis;
    expect(sometimes).toHaveLength(1);
    expect(sometimes[0].params).toMatchObject([{ name: 'shop', required: false }]);
  });

  it('finds the base address', () => {
    expect(pathsOf('axios.create({ baseURL: "/rest" }); c.get("/users")')).toEqual(['/rest/users']);
    expect(pathsOf('x.baseUrl = "https://api.own.test/"; c.get("/users")')).toEqual(['https://api.own.test/users']);
    const calls = 'c.get("/settings"); c.get("/users"); c.get("/teams")';
    expect(pathsOf(calls, [known('/rest/settings'), known('/rest/users')])).toEqual(['/rest/teams']);
    expect(pathsOf(calls, [known('/rest/settings')])).toContain('/teams');
    expect(pathsOf('a({ baseURL: "/rest" }); b({ baseURL: "/other" }); c.get("/users")')).toEqual(['/users']);
    expect(pathsOf('const ROOT = "/rest"; a({ baseURL: ROOT }); c.get("/users")')).toEqual(['/rest/users']);
    expect(pathsOf('e = "/rest"; a({ baseURL: e }); c.get("/users")')).toEqual(['/rest/users']);
    expect(pathsOf('e = "text/html"; a({ baseURL: e }); c.get("/users")')).toEqual(['/users']);
    expect(pathsOf('ROOT = "/rest"; ROOT = "/v2"; a({ baseURL: ROOT }); c.get("/users")')).toEqual(['/users']);
    expect(pathsOf('http = (path) => fetch("/api" + path); c.get("/users")')).toEqual(['/api/users']);
  });

  it('does not put addresses of another host on this one', () => {
    const foreign = 'axios.create({ baseURL: "https://api.other.example" });';
    expect(pathsOf(`${foreign} c.get("/users"); c.get("/api/teams"); c({ url: "/api/a" }); fetch("/api/own")`)).toEqual(['/api/own']);
    expect(pathsOf(`${foreign} b({ baseURL: "/rest" }); c.get("/users"); c.get("/api/teams"); fetch("/items")`)).toEqual([
      '/api/teams',
      '/rest/items',
    ]);
    const files = [foreign, 'c.get("/api/teams")'].map((source) => readScript(source));
    expect(suggestApis(files, { url: `${OWN}/` }).apis).toHaveLength(1);
  });

  it.each([
    'navigate("/users")',
    'fetch("/static/logo.svg")',
    'fetch("/app.js")',
    'fetch("/help.html")',
    'var a = "/api/v2"',
    'fetch(`/api/v${n}/items`)',
    'fetch(`/api/item-${n}`)',
    'c.get(`/${a}/${b}`)',
    'c.get(root + "/users")',
    'var a = "text/html"',
    'fetch("https://maps.other.example/api/x")',
    'fetch("//maps.other.example/api/x")',
    'fetch(`https://${shop}.own.test/api/x`)',
    'fetch("/api/../x")',
    'fetch("/api/some thing")',
    'fetch("/api" + path)',
    'fetch(`/api/v1${path}`)',
    'fetch("/api/v1")',
    'router({ path: "/users" })',
    'map.get("some/key")',
  ])('throws away what is not an API: %s', (source) => {
    expect(suggest(source)).toEqual({ apis: [], unused: 0, left: 0 });
  });

  it.each([
    'fetch("/api/graphql")',
    'fetch("/api/logout")',
    'c.get("/api/cart/add")',
    'c.post("/api/orders")',
    'navigator.sendBeacon("/api/track", data)',
    'c.request({ path: "/pets", method: "POST" })',
    'fetch("/api/orders?action=" + a)',
  ])('counts what is not used: %s', (source) => {
    expect(suggest(source)).toEqual({ apis: [], unused: 1, left: 0 });
  });

  it('never keeps a key', () => {
    const { apis } = suggest(`
      fetch("/api/x?key=AbCd1234EfGh5678");
      fetch("/api/hooks/T01/abcdef0123456789abcdef");
      fetch("/api/token/a1b2");
      fetch("https://u:p4ss@own.test/api/x");
      fetch("/api/list?format=json");
    `);
    expect(JSON.stringify(apis)).not.toMatch(/AbCd1234|abcdef0123|a1b2|p4ss/);
    expect(apis.map(({ url }) => url)).toEqual([`${OWN}/api/x`, `${OWN}/api/list?format=json`]);
    expect(apis[0].params).toMatchObject([{ name: 'key', required: true }]);
    expect(apis[0].params![0]).not.toHaveProperty('defaultValue');
  });

  it('ranks good suggestions first', () => {
    const noise = Array.from({ length: 60 }, (_, at) => `"/api/noise-${String.fromCharCode(97 + (at % 26))}${'x'.repeat(at)}"`);
    const paths = pathsOf(`${noise.join(';')};fetch("/api/telemetry");fetch("/api/orders")`);
    expect(paths[0]).toBe('/api/orders');
    expect(paths.indexOf('/api/telemetry')).toBeGreaterThan(0);
  });

  it('marks a method nobody stated', () => {
    expect(suggest('load("/api/a")').apis[0]).toMatchObject({ method: 'GET', methodGuessed: true });
    expect(suggest('load("/api/a"); fetch("/api/a")').apis[0]).not.toHaveProperty('methodGuessed');
  });

  it('leaves out known APIs', () => {
    const source = 'fetch(`/api/items/${id}`); fetch(`/api/items/${id}/reviews`); fetch("/api/items/recent")';
    expect(pathsOf(source, [known('/api/items/{item_id}')])).toEqual(['/api/items/recent', '/api/items/{id}/reviews']);
    expect(pathsOf(source, [known('/api/items/7')])).toContain('/api/items/{id}');
  });

  it('keeps siblings apart', () => {
    expect(pathsOf([...'abcdef'].map((name) => `fetch("/api/${name}");`).join(''))).toHaveLength(6);
  });

  it('names the files a script loads', () => {
    const { imports } = readScript('import("./chunk-a1.js"); "/x/b.mjs"; "https://cdn.test/c.js"; "lodash.js"; "./d.css"');
    expect(imports).toEqual(['./chunk-a1.js', '/x/b.mjs', 'https://cdn.test/c.js']);
  });

  it('drops strings no address can be as long as', () => {
    expect(callOf(`fetch("/api/${'a/'.repeat(200)}")`)).toBeUndefined();
    expect(callOf(`fetch("/api/" + "${'x'.repeat(2_000)}")`)).toBeUndefined();
  });

  it.each([
    '=/[',
    'f(',
    'f("/a",',
    '"/a".concat(',
    '`/a${',
    '{url:"/a",',
    '"\n',
    '"/a"+',
    'fetch("/a"+x,{a:',
    '{x}/',
    '/',
  ])('finishes on crafted files: %j', (part) => {
    const startedAt = performance.now();
    suggest(part.repeat(1_000_000 / part.length));
    suggest(`"${part.repeat(1_000_000 / part.length)}`);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it('finishes on an unclosed quote followed by backslashes', () => {
    const startedAt = performance.now();
    suggest(`"${'\\'.repeat(1_000_000)}`);
    suggest(`"${'\\u{'.repeat(300_000)}`);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it('judges a bounded number of addresses, requests first', () => {
    const noise = Array.from({ length: 5_500 }, (_, at) => `"/api/${[...String(at)].map((digit) => 'abcdefghij'[+digit]).join('')}"`);
    const files = [...noise.map((text) => `${text};`).join('').match(/.{1,40000};/g)!, 'fetch("/api/orders")'].map((source) => readScript(source));
    const { apis } = suggestApis(files, { url: `${OWN}/` });
    expect(apis).toHaveLength(2_000);
    expect(apis[0].url).toBe(`${OWN}/api/orders`);
  });
});

interface Reply {
  status?: number;
  type?: string;
  body?: string;
  location?: string;
}

interface SeenRequest {
  method: string;
  path: string;
  cookie: string;
  custom: string;
}

interface ScriptedSite {
  url: string;
  replies: Map<string, Reply | ((request: SeenRequest) => Reply)>;
  requests: SeenRequest[];
  close(): Promise<void>;
}

async function startScriptedSite(): Promise<ScriptedSite> {
  const replies: ScriptedSite['replies'] = new Map();
  const requests: SeenRequest[] = [];
  const server = http.createServer(({ method = '', url: path = '', headers }, res) => {
    const request = { method, path, cookie: headers.cookie ?? '', custom: String(headers['x-custom'] ?? '') };
    requests.push(request);
    const reply = replies.get(path) ?? replies.get('*') ?? { status: 404 };
    const { status = 200, type, body = '', location } = typeof reply === 'function' ? reply(request) : reply;
    const usual = path.includes('.js') ? 'text/javascript' : path.startsWith('/api') ? 'application/json' : 'text/html';
    res.writeHead(status, { 'content-type': type ?? usual, ...(location ? { location } : {}) }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    replies,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const page = (...files: string[]) => ({
  body: `<html><head>${files.map((file) => `<script src="${file}"></script>`).join('')}</head><body></body></html>`,
});
async function longestPause(run: () => Promise<unknown>): Promise<{ max: number }> {
  let last = performance.now();
  let max = 0;
  const timer = setInterval(() => {
    max = Math.max(max, performance.now() - last);
    last = performance.now();
  }, 5);
  await run();
  clearInterval(timer);
  return { max: Math.max(max, performance.now() - last) };
}

const ITEMS = [
  { id: 3, name: 'Lamp', price: 4 },
  { id: 4, name: 'Desk', price: 40 },
];

describe('Searching a site', () => {
  let web: ScriptedSite;
  let cdn: ScriptedSite;
  let dataDir: string;
  let store: BlueprintStore;
  let vault: SessionVault;
  let app: Web2McpApp;
  let server: http.Server;
  let base: string;

  const load = async () => (await store.getSite('shop'))!;
  const change = (patch: Partial<SiteBlueprint>) =>
    store.mutateSite('shop', (site) => ({ ...site, ...patch }), { reason: 'test', source: 'manual' });
  const call = async (method: string, route: string, body?: object) => {
    const response = await fetch(`${base}/api/sites/shop${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const search = async (hosts?: string[]) => {
    const { status, body } = await call('POST', '/scripts', hosts && { hosts });
    expect(status).toBe(200);
    return body.site as SiteBlueprint;
  };
  const found = ({ capturedApis = [] }: SiteBlueprint) =>
    capturedApis.filter(({ source }) => source === 'script').map(({ url }) => url.replace(web.url, ''));
  const add = (apiPath: string, params?: object) =>
    call('POST', '/tools/from-api', { apiUrl: web.url + apiPath, method: 'GET', params });
  const dismiss = (apiPath: string, dismissed: boolean) =>
    call('PATCH', '/apis', { apiUrl: web.url + apiPath, method: 'GET', dismissed });
  const pathsSeen = () => web.requests.map(({ path }) => path);
  const script = (path: string, body: string) => web.replies.set(path, { body });
  const branch = (name: string, state: SiteBranch['state']): SiteBranch => ({
    id: name,
    parentId: 'home',
    pattern: `/${name}`,
    samples: [`${web.url}/${name}`],
    depth: 1,
    linkCount: 1,
    state,
    enabled: true,
  });

  beforeEach(async () => {
    [web, cdn] = await Promise.all([startScriptedSite(), startScriptedSite()]);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web2mcp-scripts-'));
    store = createBlueprintStore(dataDir);
    vault = createSessionVault(dataDir);
    app = createApp({ store, sessionVault: vault, allowLocalhost: true });
    server = http.createServer(app.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const now = new Date().toISOString();
    await store.saveSite({
      id: 'site_shop',
      slug: 'shop',
      name: 'Shop',
      url: `${web.url}/`,
      origin: web.url,
      description: '',
      status: 'healthy',
      version: 1,
      allowLocalhost: true,
      tools: [],
      createdAt: now,
      updatedAt: now,
    });
    web.replies.set('/', page('/app.js'));
  });

  afterEach(async () => {
    await app.close();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await Promise.all([web.close(), cdn.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('finds and adds an API no page has called', async () => {
    script('/app.js', 'import("./chunk.js")');
    script('/chunk.js', 'export const load = (id) => fetch(`/api/items/${id}`)');
    for (const item of ITEMS) script(`/api/items/${item.id}`, JSON.stringify(item));
    const site = await search();
    expect(found(site)).toEqual(['/api/items/{id}']);
    expect(site.scripts).toMatchObject({ files: 2, skippedFiles: 0, unusedApis: 0, otherHosts: [] });
    expect(found(await load())).toEqual(['/api/items/{id}']);
    const { scripts, capturedApis } = siteBlueprintSchema.parse(site);
    expect([scripts, capturedApis]).toEqual([site.scripts, site.capturedApis]);
    expect(JSON.stringify(buildPortableExportBundle(site).files)).not.toMatch(/searchedAt|api\/items/);
    expect(pathsSeen()).toEqual(['/', '/app.js', '/chunk.js']);

    expect((await add('/api/items/{id}')).body.error).toBe('Give an example value for: id');
    const added = await add('/api/items/{id}', { id: 3 });
    expect(added).toMatchObject({ status: 201, body: { tool: { kind: 'detail', method: 'GET' } } });
    expect(pathsSeen().slice(3)).toEqual(['/api/items/3']);
    const ran = await call('POST', `/tools/${added.body.tool.name}/invoke`, { params: { id: 4 } });
    expect(ran.body).toMatchObject({ ok: true, data: { name: 'Desk' } });
  });

  it('sends only what it says', async () => {
    const headers = { Cookie: 'sid=MARKER', 'X-Custom': 'MARKER' };
    const tree = [
      { ...branch('home', 'live'), parentId: undefined },
      ...['one', 'two', 'three', 'four', 'five'].map((name) => branch(name, 'live')),
      branch('six', 'pending'),
    ];
    await change({ headers, tree });
    await vault.saveSession('site_shop', {
      cookies: [{ name: 'login', value: 'MARKER', domain: '127.0.0.1', path: '/' }],
      origins: [],
    } as never);
    for (const name of ['one', 'two', 'three', 'four', 'five', 'six']) web.replies.set(`/${name}`, page(`/${name}.js`));
    for (const name of ['app', 'one', 'two', 'three', 'four']) script(`/${name}.js`, `fetch("/api/${name}")`);
    expect(found(await search())).toHaveLength(5);
    expect(pathsSeen()).toEqual([
      ...['/', '/one', '/two', '/three', '/four'],
      ...['/app.js', '/one.js', '/two.js', '/three.js', '/four.js'],
    ]);
    expect(new Set(web.requests.map(({ method }) => method))).toEqual(new Set(['GET']));
    for (const { path: address, cookie, custom } of web.requests) {
      expect(`${cookie}${custom}`.includes('MARKER')).toBe(!address.endsWith('.js'));
    }
  });

  it('asks before reading another host', async () => {
    const { host } = new URL(cdn.url);
    web.replies.set('/', page('/app.js', `${cdn.url}/a.js`, `${cdn.url}/b.js`, '/moved.js'));
    web.replies.set('/moved.js', { status: 302, location: `${cdn.url}/c.js` });
    script('/app.js', 'fetch("/api/own")');
    cdn.replies.set('*', { body: 'fetch("/api/partner")', type: 'text/javascript' });
    const first = await search();
    expect(found(first)).toEqual(['/api/own']);
    expect(first.scripts).toMatchObject({ files: 1, skippedFiles: 1, otherHosts: [{ host, files: 2 }] });
    await search(['other.test:80']);
    expect(cdn.requests).toEqual([]);

    const second = await search([host]);
    expect(found(second)).toEqual(['/api/own', '/api/partner']);
    expect(second.scripts).toMatchObject({ otherHosts: [] });
    const errorFor = async (hosts: string[]) => {
      const { status, body } = await call('POST', '/scripts', { hosts });
      expect(status).toBe(400);
      return body.error;
    };
    for (const wrong of ['https://x.test/', 'cdn_a.x.test', '[::1]']) {
      expect(await errorFor([wrong])).toBe('Host names may only have letters, digits, dots and hyphens, such as cdn.example.com');
    }
    expect(await errorFor(Array(11).fill(host))).toBe('Name at most 10 hosts');
  });

  it('keeps to its limits', async () => {
    const files = Array.from({ length: 60 }, (_, at) => `/f${at}.js`);
    web.replies.set('/', page(...files));
    for (const file of files) script(file, `fetch("/api/things/${'x'.repeat(files.indexOf(file) + 1)}")`);
    script('/f3.js', `fetch("/api/large");${' '.repeat(6_000_000)}`);
    const site = await search();
    expect(pathsSeen().filter((address) => address.endsWith('.js'))).toHaveLength(40);
    expect(site.scripts).toMatchObject({ files: 39, skippedFiles: 21 });
    expect(site.scripts).not.toHaveProperty('apisCut');
    expect(found(site)).not.toContain('/api/large');
    const names = [...'abcdefgh'].flatMap((first) => [...'abcdefgh'].map((second) => `${first}${second}`));
    script('/f0.js', names.map((name) => `fetch("/api/more/${name}");`).join(''));
    const cut = await search();
    expect(found(cut)).toHaveLength(40);
    expect(cut.scripts).toMatchObject({ unusedApis: found(site).length - 1 + names.length - 40, apisCut: true });
  });

  it('keeps what it has when time runs out', async () => {
    script('/app.js', 'fetch("/api/in-time")');
    const options = { siteUrl: web.url, hosts: [], signedIn: false, allowLocalhost: true };
    const html = `${page('/app.js', '/slow.js', '/later.js').body}<script>fetch("/api/inline")</script>`;
    const late = await readSiteScripts([{ url: web.url, html }], { ...options, deadline: Date.now() - 1 });
    expect(late).toMatchObject({ findings: [], files: 0, skippedFiles: 3 });
    const slowFetch = ((address: string, init: RequestInit) =>
      address.endsWith('/slow.js')
        ? new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('Aborted'))))
        : fetch(address, init)) as typeof fetch;
    const startedAt = performance.now();
    const part = await readSiteScripts([{ url: web.url, html }], {
      ...options,
      deadline: Date.now() + 700,
      fetchImpl: slowFetch,
    });
    expect(performance.now() - startedAt).toBeLessThan(3_000);
    expect(part).toMatchObject({ files: 1, skippedFiles: 2 });
    expect(part.findings.flatMap(({ calls }) => calls.map(({ address }) => address))).toEqual(['/api/inline', '/api/in-time']);
    expect(pathsSeen()).toEqual(['/app.js']);
  });

  it('takes a home page answer for nothing', async () => {
    script('/app.js', 'fetch("/api/items")');
    await search();
    web.replies.clear();
    web.replies.set('*', { ...page('/app.js'), type: 'text/javascript' });
    web.replies.set('/', page('/app.js'));
    expect(await call('POST', '/scripts')).toEqual({ status: 409, body: { error: 'None of the scripts could be read' } });
    web.replies.set('/', { status: 500 });
    expect(await call('POST', '/scripts')).toEqual({ status: 409, body: { error: expect.stringMatching(/^The home page could not be read: HTTP 500/) } });
    expect(found(await load())).toEqual(['/api/items']);
  });

  it('keeps rejected suggestions away', async () => {
    script('/app.js', 'fetch(`/api/items/${id}`)');
    await search();
    const { body } = await dismiss('/api/items/{id}', true);
    expect(body.site.capturedApis).toMatchObject([{ source: 'script', dismissed: true }]);
    script('/app.js', 'fetch(`/api/items/${id}`); fetch("/api/items/recent")');
    const site = await search();
    expect(site.capturedApis!.map(({ url, dismissed }) => [url.replace(web.url, ''), dismissed])).toEqual([
      ['/api/items/{id}', true],
      ['/api/items/recent', undefined],
    ]);
    const restored = await dismiss('/api/items/{id}', false);
    expect(restored.body.site.capturedApis.some((api: CapturedApiEndpoint) => 'dismissed' in api)).toBe(false);

    await change({ capturedApis: [{ ...known('/api/r'), url: `${web.url}/api/r`, source: 'recorded' }] });
    expect((await dismiss('/api/r', true)).status).toBe(404);
    expect((await dismiss('/api/none', true)).status).toBe(404);
  });

  it('forgets the oldest of 200 rejected suggestions', async () => {
    const entry = (name: string, rest: object) => ({ ...known(name), url: `${web.url}${name}`, source: 'script' as const, ...rest });
    const rejected = Array.from({ length: 200 }, (_, at) => entry(`/api/old/${at}`, { dismissed: true as const }));
    await change({ capturedApis: [...rejected, entry('/api/new', {})] });
    const { body } = await dismiss('/api/new', true);
    const urls = body.site.capturedApis.map(({ url }: CapturedApiEndpoint) => url.replace(web.url, ''));
    expect(urls).toHaveLength(200);
    expect([urls[0], urls.at(-1)]).toEqual(['/api/old/1', '/api/new']);
  });

  it('replaces old suggestions, keeps used ones', async () => {
    script('/app.js', 'fetch("/api/used"); fetch("/api/unused")');
    script('/api/used', JSON.stringify(ITEMS));
    await search();
    expect((await add('/api/used')).status).toBe(201);
    script('/app.js', 'fetch("/api/next")');
    expect(found(await search())).toEqual(['/api/used', '/api/next']);
  });

  it('makes one tool of two Adds at the same moment', async () => {
    script('/app.js', 'fetch("/api/used")');
    script('/api/used', JSON.stringify(ITEMS));
    await search();
    const answers = await Promise.all([add('/api/used'), add('/api/used')]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 201]);
    expect(answers[0].body.tool).toEqual(answers[1].body.tool);
    for (const { body } of answers) expect(body.site.tools).toHaveLength(1);
    expect((await load()).tools).toHaveLength(1);
  });

  it('saves revisions for tools, not for suggestions', async () => {
    script('/app.js', 'fetch("/api/used"); fetch("/api/other")');
    script('/api/used', JSON.stringify(ITEMS));
    const count = async () => (await store.listRevisions('site_shop')).length;
    const before = await count();
    await search();
    await dismiss('/api/other', true);
    await dismiss('/api/other', false);
    expect(await count()).toBe(before);
    await add('/api/used');
    expect(await count()).toBe(before + 1);
  });

  it('does not suggest what a tool already calls', async () => {
    script('/app.js', 'fetch("/api/used")');
    script('/api/used', JSON.stringify(ITEMS));
    await search();
    await add('/api/used');
    await change({ capturedApis: [] });
    expect(found(await search())).toEqual([]);
  });

  it('lets better evidence win', async () => {
    script('/app.js', 'fetch(`/api/items/${id}`); fetch("/api/used"); fetch("/api/other")');
    script('/api/used', JSON.stringify(ITEMS));
    await search();
    await add('/api/used');
    const published = (name: string) => ({ ...known(name), url: web.url + name, source: 'published' as const });
    const spec = { url: '', apis: [published('/api/items/{item_id}'), published('/api/used')], unused: 0 };
    const site = addPublished(await load(), { pages: [], spec }, '');
    expect(site.capturedApis!.map(({ url, source }) => [url.replace(web.url, ''), source])).toEqual([
      ['/api/used', 'script'],
      ['/api/other', 'script'],
      ['/api/items/{item_id}', 'published'],
    ]);

    const recorded = [{ ...known('/api/other'), url: `${web.url}/api/other`, source: 'recorded' as const }];
    expect(addSuggestions([], recorded, await load())).toMatchObject({ added: 1, alreadyKnown: 0 });
    await dismiss('/api/other', true);
    expect(addSuggestions([], recorded, await load())).toMatchObject({ added: 1, alreadyKnown: 0 });
  });

  it('keeps a rejected published API away', async () => {
    const published = { ...known('/api/pets/{pet_id}'), source: 'published' as const };
    const rejected = [{ ...published, dismissed: true as const }];
    const renamed = { ...published, url: published.url.replace('pet_id', 'id') };
    const spec = { url: '', apis: [renamed], unused: 0 };
    const site = addPublished({ ...(await load()), capturedApis: rejected }, { pages: [], spec }, '');
    expect(site.capturedApis).toEqual(rejected);
  });

  it('never follows a page to another host', async () => {
    const tree = [{ ...branch('home', 'live'), parentId: undefined }, branch('one', 'live'), branch('two', 'unexplored')];
    await change({ tree });
    script('/app.js', 'fetch("/api/own")');
    for (const name of ['/one', '/two']) web.replies.set(name, { status: 302, location: `${cdn.url}/away` });
    cdn.replies.set('*', page());
    expect(found(await search())).toEqual(['/api/own']);
    const { branch: grown } = await app.grower.grow('shop', '/two', 'user');
    expect(grown).toMatchObject({ state: 'failed', error: `The page leads to another site: ${cdn.url}` });
    expect(cdn.requests).toEqual([]);
  });

  it('judges long addresses without a long pause', async () => {
    const letters = (at: number) => [676, 26, 1].map((size) => String.fromCharCode(97 + (Math.floor(at / size) % 26))).join('');
    const names = Array.from({ length: 19 }, (_, at) => `aB${letters(at)}=1`).join('&');
    const calls = Array.from({ length: 5_000 }, (_, at) => `fetch("/api/${letters(at)}/${'aBcD/'.repeat(25)}x?${names}");`);
    script('/app.js', calls.join(''));
    const { max } = await longestPause(() => search());
    expect(max).toBeLessThan(1_000);
  });

  it('explains failures', async () => {
    script('/app.js', 'fetch("/api/closed"); fetch("/api/moved"); load("/api/guessed"); fetch("/api/stated")');
    await search();
    web.replies.set('/api/closed', { status: 401 });
    web.replies.set('/api/moved', { status: 302, location: '/login' });
    web.replies.set('/login', { body: '<form></form>' });
    web.replies.set('/api/guessed', { status: 405 });
    web.replies.set('/api/stated', { status: 405 });
    const errorOf = async (name: string) => {
      const { status, body } = await add(name);
      expect(status).toBe(422);
      return body.error;
    };
    expect(await errorOf('/api/closed')).toBe('Requires browser session or auth headers');
    expect(await errorOf('/api/moved')).toBe('Requires browser session or auth headers');
    expect(await errorOf('/api/guessed')).toMatch(/^HTTP 405.*tried as a read \(GET\)$/);
    expect(await errorOf('/api/stated')).toMatch(/^HTTP 405(?!.*tried as a read)/);
    const site = await load();
    expect(site.tools).toEqual([]);
    expect(found(site)).toHaveLength(4);
  });

  it('adds a private API with the saved login', async () => {
    await change({ headers: { Cookie: 'sid=1' } });
    script('/app.js', 'load("/api/private")');
    const answer = [{ name: 'MARKER', 'jane@x.test': 'a', id: 1 }];
    web.replies.set('/api/private', ({ cookie }) => (cookie === 'sid=1' ? { body: JSON.stringify(answer) } : { status: 401 }));
    await search();
    expect((await add('/api/private')).status).toBe(201);
    const site = await load();
    expect(JSON.stringify(site)).not.toMatch(/MARKER|jane/);
    expect(site.capturedApis![0]).not.toHaveProperty('sampleItems');
    expect(site.capturedApis![0]).not.toHaveProperty('methodGuessed');
    expect(site.tools[0].fields.map(({ name, fingerprint }) => [name, fingerprint.sampleValues])).toEqual([
      ['name', []],
      ['id', []],
    ]);
  });

  it('keeps page data out on signed-in sites', async () => {
    const inline = '<script>window.d = "/api/teams/jane"; fetch("/api/called")</script><script type="application/json">"/api/data"</script>';
    web.replies.set('/', { body: inline });
    expect(found(await search())).toEqual(['/api/called', '/api/teams/jane']);
    web.replies.set('/', { body: `${inline}${page('/app.js').body}` });
    script('/app.js', 'open("/called")');
    for (const name of ['X-Api-Key', 'Cookie']) {
      await change({ headers: {} });
      expect(found(await search())).toContain('/api/teams/jane');
      await change({ headers: { [name]: 'made-up' } });
      expect(found(await search())).toEqual(['/api/called']);
    }
    const state = '{"user":{"url":"/api/teams/jane"},"cfg":{"baseUrl":"/jane-space"}}';
    web.replies.set('/', { body: `<script>window.s=${state}</script>${page('/app.js').body}` });
    script('/app.js', 'c.get("/orders"); fetch("/api/account/billing")');
    expect(found(await search())).toEqual(['/api/account/billing', '/orders']);
  });

  it('adds a single object', async () => {
    script('/app.js', 'fetch("/api/profile"); fetch("/api/empty"); fetch("/api/wrapped")');
    script('/api/profile', '{"name":"x"}');
    script('/api/empty', '{"items":[]}');
    script('/api/wrapped', JSON.stringify({ ok: true, data: { items: ITEMS } }));
    await search();
    expect((await add('/api/profile')).body.tool).toMatchObject({ kind: 'detail', itemsJsonPath: '$' });
    expect((await add('/api/empty')).status).toBe(422);
    expect((await add('/api/wrapped')).body.tool).toMatchObject({ kind: 'collection', itemsJsonPath: 'data.items' });
  });

  it('reads the script tags of a page', async () => {
    script('/deep/a.js', 'fetch("/api/a")');
    script('/deep/b.js?x=1&y=2', 'fetch("/api/b")');
    script('/deep/c.js', 'fetch("/api/c")');
    script('/deep/d.js', 'fetch("/api/d")');
    web.replies.set('/', {
      body: `<!-- <script src="/old.js"></script> --><base href="/deep/"><SCRIPT defer SRC='a.js'></SCRIPT>
        <script type=module src="b.js?x=1&amp;y=2"></script><link rel="modulepreload" href=c.js>
        <link rel=preload as=script href="d.js"><link rel="stylesheet" href="e.css"><script type="importmap" src="f.js"></script>`,
    });
    expect(found(await search())).toEqual(['/api/a', '/api/b', '/api/c', '/api/d']);
    expect(pathsSeen()).toEqual(['/', '/deep/a.js', '/deep/b.js?x=1&y=2', '/deep/c.js', '/deep/d.js']);
  });

  it.each(['<script>', '<script ', '<!--', '<link ', '<script src=/a.js></script>', '<script src="', '<link rel=" '])(
    'reads crafted pages quickly: %j',
    async (part) => {
      const startedAt = performance.now();
      const html = part.repeat(5_000_000 / part.length);
      await readSiteScripts([{ url: web.url, html }], { siteUrl: web.url, hosts: [], signedIn: false, deadline: startedAt });
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    },
  );
});
