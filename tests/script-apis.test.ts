import { describe, expect, it } from 'vitest';
import { readScript, suggestApis } from '../src/server/discovery/scriptApis.js';
import { scanScript } from '../src/server/discovery/scriptScanner.js';
import type { CapturedApiEndpoint } from '../src/shared/types.js';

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
    expect(calls[0]).toMatchObject({ address: '/api/items', request, bare: source.startsWith('var') });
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
  ])('throws away what is not an API: %s', (source) => {
    expect(suggest(source)).toEqual({ apis: [], unused: 0 });
  });

  it.each([
    'fetch("/api/graphql")',
    'fetch("/api/logout")',
    'c.get("/api/cart/add")',
    'c.post("/api/orders")',
    'fetch("/api/orders?action=" + a)',
  ])('counts what is not used: %s', (source) => {
    expect(suggest(source)).toEqual({ apis: [], unused: 1 });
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
    const files = [...noise.map((text) => `${text};`).join('').match(/.{1,40000};/g)!, 'fetch("/api/orders")'].map(readScript);
    const { apis } = suggestApis(files, { url: `${OWN}/` });
    expect(apis).toHaveLength(5_000);
    expect(apis[0].url).toBe(`${OWN}/api/orders`);
  });
});
