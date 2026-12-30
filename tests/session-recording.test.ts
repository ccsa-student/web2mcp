import { describe, expect, it } from 'vitest';
import {
  addSuggestions,
  apiShape,
  coversApi,
  describePattern,
  groupApiCalls,
  isReadOnlyQuery,
  isWriteLike,
} from '../src/server/discovery/apiPatterns.js';
import {
  isRecordedHost,
  judgeCall,
  summarizeCall,
  toSuggestion,
  type RecordedCall,
  type SeenCall,
} from '../src/server/discovery/recordedCall.js';
import type { CapturedApiEndpoint, SiteBlueprint } from '../src/shared/types.js';

const B = 'https://shop.test';

const get = (path: string, shape?: string) => ({ method: 'GET', url: B + path, shape });
const urlsOf = (paths: string[], shape?: string) => groupApiCalls(paths.map((path) => get(path, shape))).map(({ url }) => url);

function seen(path: string, change: Partial<SeenCall> = {}): SeenCall {
  return {
    method: 'GET',
    url: path.startsWith('http') ? path : B + path,
    resourceType: 'fetch',
    status: 200,
    contentType: 'application/json; charset=utf-8',
    headers: {},
    ...change,
  };
}

function graphql(query: unknown, variables?: object, rest: object = {}): SeenCall {
  return seen('/graphql', { method: 'POST', body: JSON.stringify({ query, variables, ...rest }) });
}

const ITEMS = { items: [{ id: 1, name: 'Lamp', price: 4 }] };

function suggest(calls: SeenCall[], answer: unknown = ITEMS): CapturedApiEndpoint | { unused: string } {
  const summaries = calls.map((call) => summarizeCall(call, answer));
  const unused = summaries.find((summary) => 'unused' in summary);
  if (unused) return unused as { unused: string };
  const patterns = groupApiCalls(summaries as RecordedCall[]);
  expect(patterns).toHaveLength(1);
  return toSuggestion(patterns[0]);
}

const suggested = (...calls: SeenCall[]) => suggest(calls) as CapturedApiEndpoint;
const paramOf = ({ params }: CapturedApiEndpoint, name: string) => params!.find((param) => param.name === name);

const entry = (path: string, change: Partial<CapturedApiEndpoint> = {}): CapturedApiEndpoint => ({
  url: B + path,
  method: 'GET',
  statusCode: 200,
  contentType: 'application/json',
  source: 'recorded',
  ...change,
});
const siteWith = (capturedApis?: CapturedApiEndpoint[]) => ({ slug: 'shop', capturedApis }) as SiteBlueprint;

describe('API patterns', () => {
  it('merges numbered addresses', () => {
    const [pattern, ...others] = groupApiCalls([get('/api/items/1'), get('/api/items/2?x=1')]);
    expect(others).toEqual([]);
    expect(pattern).toMatchObject({ method: 'GET', url: `${B}/api/items/{id}` });
    expect(pattern.calls).toHaveLength(2);
    expect(urlsOf(['/api/v1/shops/3/items/4.json'])).toEqual([`${B}/api/v1/shops/{id}/items/{id2}.json`]);
  });

  it.each([
    ['/a/9f8e7d6c5b4a39281', '/a/{id}'],
    ['/a/Zk3p9Qx7Lm2Vt8Rb', '/a/{id}'],
    ['/a/eyJh-bG4_ciO5.iJIUz1', '/a/{id}'],
    ['/a/alice@x.test', '/a/{id}'],
    ['/a/alice%40x.test', '/a/{id}'],
    ['/a/jane%20doe', '/a/{id}'],
    ['/users/jane-doe/orders', '/users/{id}/orders'],
    ['/users/me/orders', '/users/me/orders'],
    ['/v1/search_products_v2', '/v1/search_products_v2'],
  ])('sees what is a value in %s', (path, expected) => {
    expect(urlsOf([path])).toEqual([B + expected]);
  });

  it('names a shape', () => {
    expect(apiShape(`${B}/api/items/7?x=1`)).toBe(`${B}/api/items/{}`);
    expect(apiShape(`${B}/api/items/{itemId}`)).toBe(`${B}/api/items/{}`);
    expect(apiShape(`${B}/api/items/{itemId}.json`)).toBe(`${B}/api/items/{}.json`);
  });

  it('merges names only when answers look alike', () => {
    const products = ['/api/products/red-shoe', '/api/products/blue-hat', '/api/products/cap'];
    expect(urlsOf(products, 'product')).toEqual([`${B}/api/products/{id}`]);
    expect(urlsOf(products.slice(1), 'product')).toHaveLength(2);
    expect(urlsOf(products)).toHaveLength(3);
    const lists = ['/api/users', '/api/orders', '/api/items', '/api/stats', '/api/tags'];
    expect(groupApiCalls(lists.map((path) => get(path, path)))).toHaveLength(5);
  });

  it('accepts placeholders from scripts', () => {
    const patterns = groupApiCalls([get('/api/items/{itemId}'), get('/api/items/7')]);
    expect(patterns.map(({ url }) => url)).toEqual([`${B}/api/items/{id}`]);
    expect(describePattern(patterns[0]).url).toBe(`${B}/api/items/{id}`);
  });

  it('keeps operations apart', () => {
    const post = (operation: string) => ({ method: 'POST', url: `${B}/graphql`, operation });
    expect(groupApiCalls([post('Items'), post('Search'), post('Items')]).map(({ operation }) => operation)).toEqual([
      'Items',
      'Search',
    ]);
    expect(urlsOf(['/w/api.php?action=list&x=1', '/w/api.php?action=stats'])).toEqual([
      `${B}/w/api.php?action=list`,
      `${B}/w/api.php?action=stats`,
    ]);
  });

  it.each([
    ['/pets/{pet_id}', '/pets/{id}', {}, true],
    ['/pets/{pet_id}', '/pets/featured', {}, true],
    ['/pets?page=1', '/pets?page=2', {}, true],
    ['/pets/1', '/pets/{id}', {}, false],
    ['/pets', '/pets', { method: 'POST' }, false],
    ['/pets', '/pets', { url: 'https://other.test/pets' }, false],
    ['/pets/{id}', '/pets/{id}/toys', {}, false],
    ['/pets/{id}.json', '/pets/{id}', {}, false],
    ['/graphql', '/graphql', { operation: 'Pets' }, false],
    ['/api?action=list', '/api?action=stats', {}, false],
  ])('knows what is already there: %s and %s %j', (known, api, change, expected) => {
    expect(coversApi(get(known), { ...get(api), ...change })).toBe(expected);
  });

  it('adds suggestions once', () => {
    const found = [entry('/a'), entry('/b/{id}')];
    const first = addSuggestions(siteWith(), found);
    expect(first).toMatchObject({ added: 2, alreadyKnown: 0, notKept: 0 });
    expect(addSuggestions(first.site, found)).toMatchObject({ site: first.site, added: 0, alreadyKnown: 2, notKept: 0 });

    const published = Array.from({ length: 40 }, (_, at) => entry(`/published${at}`, { source: 'published' }));
    const many = Array.from({ length: 45 }, (_, at) => entry(`/recorded${at}`));
    const { site, ...counts } = addSuggestions(siteWith(published), many);
    expect(counts).toEqual({ added: 40, alreadyKnown: 0, notKept: 5 });
    expect(site.capturedApis).toEqual([...published, ...many.slice(0, 40)]);
  });

  it('keeps a fixed address beside the pattern found with it', () => {
    expect(addSuggestions(siteWith(), [entry('/items/{id}'), entry('/items/featured'), entry('/items/featured')])).toMatchObject({
      added: 2,
    });
  });

  it.each([
    ...'/apply /claim/4 /complete/4 /trash/4 /put'.split(' ').map((path) => [path, true] as const),
    ...'/getClaim /claims /find-trash /list_complete /completed /autocomplete /api/auto-complete /autoComplete'
      .split(' ')
      .map((path) => [path, false] as const),
  ])('tells reading from changing in the address %s', (path, expected) => {
    expect(isWriteLike(B + path)).toBe(expected);
  });

  it.each([
    ['{ a }', true],
    ['query A { mutationLog }', true],
    ['query mutationLog { a }', true],
    ['fragment F on Item { id } query A { items { ...F } }', true],
    ['query A { a(text: "} mutation {") }', true],
    ['# mutation\nquery A { a }', true],
    ['query A($x: Filter = { a: 1 }) { a(x: $x) }', true],
    ['mutation M { a }', false],
    ['query A { a } mutation M { b }', false],
    ['query A { a } # x\rmutation M { b }', false],
    ['query A { a(t: """ \\""" """) } mutation M { b }', false],
    ['query A { a } } mutation M { b } {', false],
    ['query A { a(t: "#") } mutation M { b }', false],
    ['subscription S { a }', false],
    ['{ a', false],
    ['shoes', false],
    ['', false],
  ])('tells reading from changing in %j', (document, expected) => {
    expect(isReadOnlyQuery(document)).toBe(expected);
  });
});

describe('recorded calls', () => {
  it('knows the hosts of a site', () => {
    const site = 'https://www.shop.test/start';
    const isRecorded = (url: string, extra: string[] = []) => isRecordedHost(url, site, extra);
    expect(isRecorded('https://api.shop.test/a')).toBe(true);
    expect(isRecorded('https://shop.test/a')).toBe(true);
    expect(isRecorded('https://badshop.test/a')).toBe(false);
    expect(isRecorded('https://shop.test.evil.test/a')).toBe(false);
    expect(isRecorded('https://shop.test:8443/a')).toBe(false);
    expect(isRecorded('https://partner.test/a')).toBe(false);
    expect(isRecorded('https://partner.test/a', ['partner.test'])).toBe(true);
    expect(isRecorded('https://api.partner.test/a', ['partner.test'])).toBe(false);
  });

  const post = (path: string, body?: string) => seen(path, { method: 'POST', body });
  const unused = (reason: string) => ({ kind: 'unused', reason });

  it.each<[string, SeenCall, object]>([
    ['a page', seen('/a', { resourceType: 'document' }), { kind: 'ignored' }],
    ['a beacon', seen('/a', { resourceType: 'ping' }), { kind: 'ignored' }],
    ['another host', seen('https://partner.test/a'), { kind: 'otherHost', host: 'partner.test' }],
    ['a tracker', seen('https://www.google-analytics.com/g/collect'), { kind: 'ignored' }],
    ['tracking', post('/api/telemetry'), { kind: 'ignored' }],
    ['a login', post('/api/login', '{"password":"x"}'), { kind: 'login' }],
    ['a login with an ending', seen('/oauth2.token/a'), { kind: 'login' }],
    ['a word that only begins like a login', seen('/api/authors'), { kind: 'api' }],
    ['a deletion', seen('/api/items/3', { method: 'DELETE' }), unused('may change data')],
    ['a form', post('/api/orders', '{"item":3}'), unused('may change data')],
    ['a search that is no GraphQL', post('/api/search', '{"query":"shoes"}'), unused('may change data')],
    ['a mutation', graphql('mutation Buy { buy }'), unused('not clearly a read-only query')],
    ['a stored query', graphql(undefined, {}, { extensions: { persistedQuery: {} } }), unused('not clearly a read-only query')],
    ['a stored query by name', graphql(undefined, {}, { operationName: 'Items' }), unused('not clearly a read-only query')],
    ['a query with text', graphql('{ user(name: "jane") { id } }'), unused('values are written into the query')],
    ['a query with a long number', graphql('{ user(id: 12345678) { id } }'), unused('values are written into the query')],
    ['a long query', graphql(`{ a ${'b '.repeat(9000)} }`), unused('request over 16 KB')],
    ['a query named like a change', graphql('query DeleteAll { a }'), unused('may change data')],
    ['a changing address', seen('/api/cart/add'), unused('may change data')],
    ['an action without a clear value', seen('/api?action=5%2Cx'), unused('may change data')],
    ['a long address', seen(`/api/${'x'.repeat(3000)}`), unused('address too long')],
    ['many segments', seen('/a'.repeat(40)), unused('address too long')],
    ['a failure', seen('/api/items', { status: 404 }), { kind: 'ignored' }],
    ['a picture', seen('/api/items', { contentType: 'image/png' }), { kind: 'ignored' }],
    ['a list', seen('/api/items'), { kind: 'api' }],
    ['a query', graphql('query Items { items { id } }'), { kind: 'api' }],
  ])('judges %s', (_name, call, verdict) => {
    expect(judgeCall(call, 'https://www.shop.test', [])).toEqual(verdict);
  });

  it('stores no private value', () => {
    const token = 'Ab3dE5fG7hI9jK1lM2nO4pQ6rS8tU0vW3xY5zA7b';
    const stored = JSON.stringify([
      suggested(seen('/api/people/alice@x.test')),
      suggested(seen('/api/users/jane-doe')),
      suggested(seen(`/api/files/${token}`)),
      suggested(
        seen(`/api/clinics?q=pregnancy&lat=54.77&zip=90210&userid=48151&sort=jane.doe&api_key=K-SECRET&bob@x.test=1`, {
          headers: { 'x-auth-token': 'H-SECRET', accept: 'application/json', 'sec-fetch-mode': 'cors', cookie: 'c=C-SECRET' },
        }),
      ),
      suggested(graphql('query Find($text: String) { find { id } }', { text: 'pregnancy', phone: 123456, token: 'V-SECRET' })),
    ]);
    for (const secret of ['alice', 'jane', token, 'pregnancy', '54.77', '90210', '48151', 'SECRET', 'bob', '123456', 'Lamp']) {
      expect(stored).not.toContain(secret);
    }
    expect(stored).toContain('"leftOut":["api_key","x-auth-token"]');
    expect(stored).toContain('"leftOut":["token"]');
  });

  it('keeps what is harmless', () => {
    const orders = suggested(seen('/api/orders/88123?page=2&sort=price&_=1700000000000&utm_source=x&page_token=abc'));
    expect(orders).toMatchObject({
      url: `${B}/api/orders/{id}?page=2&sort=price`,
      method: 'GET',
      source: 'recorded',
      queryParams: ['page', 'sort', 'page_token'],
    });
    expect(orders).not.toHaveProperty('sampleItems');
    expect(paramOf(orders, 'id')).toMatchObject({ in: 'path', required: true, defaultValue: '88123' });
    expect(paramOf(orders, 'page_token')).toMatchObject({ in: 'query', required: false });
    expect(paramOf(suggested(seen('/api/users/88123')), 'id')).not.toHaveProperty('defaultValue');
    expect(paramOf(suggested(seen('/api/phone/88123')), 'id')).not.toHaveProperty('defaultValue');
    expect(paramOf(suggested(seen('/api/orders/88123456789')), 'id')).not.toHaveProperty('defaultValue');
  });

  it('asks for what it did not store', () => {
    const always = suggested(seen('/api/find?q=red&id=3'), seen('/api/find?q=blue'));
    expect(paramOf(always, 'q')).toMatchObject({ in: 'query', required: true, queryParamName: 'q' });
    expect(paramOf(always, 'q')).not.toHaveProperty('defaultValue');
    expect(paramOf(suggested(seen('/api/find?q=red'), seen('/api/find')), 'q')).toMatchObject({ required: false });

    const clash = suggested(seen('/api/items/3?id=7'));
    expect(paramOf(clash, 'id_2')).toMatchObject({ in: 'query', queryParamName: 'id' });

    const query = 'query Search($text: String, $first: Int, $after: String) { items { id } }';
    const search = suggested(graphql(query, { text: 'red shoes', first: 10, after: 'xyz', wide: true }));
    expect(search).toMatchObject({
      method: 'POST',
      isGraphql: true,
      graphqlOperationName: 'Search',
      graphqlVariables: { first: 10, after: null, wide: true },
      params: [{ name: 'text', in: 'variable', type: 'string', required: true, queryParamName: 'text' }],
    });
    expect(JSON.parse(search.requestBody!)).toEqual({ query, variables: { first: 10, after: null, wide: true } });

    expect(suggest([graphql(query, { filter: { name: 'jane' } })])).toEqual({ unused: expect.any(String) });
    expect(suggest([graphql(query, { filter: { ids: ['a'.repeat(9)] } })])).toEqual({ unused: expect.any(String) });
    expect(suggest([graphql(query, { filter: { sort: 'price', inStock: true, max: 20 } })])).toMatchObject({
      graphqlVariables: { filter: { sort: 'price', inStock: true, max: 20 } },
    });
  });

  it('names an operation without a name after its first field', () => {
    expect(suggested(graphql('{ list: items { id } }')).graphqlOperationName).toBe('items');
    expect(suggested(graphql('query A { a } query B { b }', {}, { operationName: 'B' }))).toMatchObject({
      graphqlOperationName: 'B',
      requestBody: expect.stringContaining('"operationName":"B"'),
    });
  });

  it('knows where the items are', () => {
    const at = (path: string, answer: unknown) => (suggest([seen(path)], answer) as CapturedApiEndpoint).itemsJsonPath;
    const tags = { name: 'Lamp', tags: [{ id: 1 }, { id: 2 }] };
    expect(at('/api/items', { data: ITEMS })).toBe('data.items');
    expect(at('/api/items/3', tags)).toBe('$');
    expect(at('/api/shops/3', ITEMS)).toBe('items');
    expect(at('/api/status', { up: true })).toBe('$');
  });

  it.each([
    [{ access_token: 'abcdefgh1' }, true],
    [{ user: { accesstoken: 'abcdefgh1' } }, true],
    [{ items: [{ id: 1 }, { id: 2, apiKey: 'abcdefgh1' }] }, true],
    [{ 'a@x.test': {} }, true],
    [{ 'Jane Doe': { id: 1 } }, true],
    [{ byId: { 48151: { id: 1 } } }, true],
    [{ list: { a: { b: { c: { d: [{ 'a@x.test': 1 }] } } } } }, true],
    [{ list: [1, 2, 3, { 'a@x.test': 1 }, {}, {}] }, true],
    [Object.fromEntries(Array.from({ length: 6000 }, (_, at) => [`field${at}x`, at])), true],
    [{ ['x'.repeat(200)]: 1 }, true],
    [{ nextPageToken: 'abcdefgh1', items: [] }, false],
    [{ nextToken: 'abcdefgh1', max_tokens: 5, author: 'Jane Doe the first' }, false],
    [{ address_1: 'x', addressLine1Formatted: 'x', thumbnail320x240Url: 'x' }, false],
  ])('refuses telling answers: %.60j', (answer, isRefused) => {
    expect('unused' in summarizeCall(seen('/api/a'), answer)).toBe(isRefused);
  });

  it('stays small and quick whatever the page sends', () => {
    const started = performance.now();
    const names = Array.from({ length: 300 }, (_, at) => `p${at}=1`).join('&');
    const many = suggested(seen(`/api/a?${names}`, { headers: Object.fromEntries(Array.from({ length: 50 }, (_, at) => [`x-${at}a`, 'v'])) }));
    expect(many.params).toHaveLength(20);
    expect(many.leftOut).toHaveLength(10);
    const required = Array.from({ length: 30 }, (_, at) => `p${at}=some+text`).join('&');
    expect(suggest([seen(`/api/a?${required}`)])).toEqual({ unused: 'needs too many values' });
    const wide = { ['k'.repeat(900_000)]: Object.fromEntries(Array.from({ length: 50_000 }, (_, at) => [`a${at}`, [{}]])) };
    expect(summarizeCall(seen('/api/a'), { a: { b: { c: wide } } })).toHaveProperty('unused');
    for (const filler of ['\n', '#', '"', '\\"""', '{ ', 'query ', '} {', 'a:']) {
      const document = `{ a ${filler.repeat(Math.floor(15_000 / filler.length))} }`;
      expect(judgeCall(graphql(document), B, [])).toBeDefined();
    }
    const names2000 = Array.from({ length: 2000 }, (_, at) => seen(`/api/a?p${at}=1&${names}`));
    expect(suggested(...names2000).queryParams).toHaveLength(20);
    const calls = Array.from({ length: 2000 }, (_, at) => get(`/${'a/'.repeat(28)}n${at}x`, 'k'.repeat(1000)));
    expect(groupApiCalls(calls)).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
