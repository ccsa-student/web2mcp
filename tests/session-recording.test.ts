import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type UnlatchApp } from '../src/server/app.js';
import {
  addSuggestions,
  apiShape,
  coversApi,
  describePattern,
  groupApiCalls,
  isReadOnlyQuery,
  isRepeatable,
  isWriteLike,
  type ApiCall,
} from '../src/server/discovery/apiPatterns.js';
import {
  isRecordedHost,
  judgeCall,
  summarizeCall,
  toSuggestion,
  type RecordedCall,
  type SeenCall,
} from '../src/server/discovery/recordedCall.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { closeHeadlessBrowser } from '../src/server/discovery/headlessBrowser.js';
import { openVisibleBrowser, windowProblem, type VisibleBrowser, type VisibleRequest } from '../src/server/discovery/visibleBrowser.js';
import { capturePickerSnapshot } from '../src/server/discovery/visualPicker.js';
import { runTier25EndpointRediscovery } from '../src/server/healing/jsonHealer.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { createSessionVault, type SessionVault } from '../src/server/store/sessionVault.js';
import { findApiTool } from '../src/shared/capturedApis.js';
import type { CapturedApiEndpoint, RecordingStatus, SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { startRecordedSite, type RecordedSite } from './helpers/recordedSite.js';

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
const siteWith = (capturedApis?: CapturedApiEndpoint[]) => ({ slug: 'shop', capturedApis, tools: [] as ToolSpec[] }) as SiteBlueprint;

const MOVED_ON =
  'the page moved on before the answer could be read; stay on the page a moment and record again';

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
    ['/users/orders/jane', '/users/orders/{id}'],
    ['/v1/search_products', '/v1/search_products'],
    ['/a/p447700900123', '/a/{id}'],
    ['/a/1990-04-12', '/a/{id}'],
    ["/odata/Customers('jane')", '/odata/{id}'],
    ['/a/items;user=jane', '/a/{id}'],
    ['/a/patients:jane', '/a/{id}'],
    ['/a/jane,doe', '/a/{id}'],
    ['/a/~jane/list', '/a/{id}/list'],
    ['/a/search/pregnancy', '/a/search/{id}'],
    ['/a/by-email/jane', '/a/by-email/{id}'],
    ['/a/userProfile/jane', '/a/userProfile/{id}'],
    ['/a/user/profile', '/a/user/profile'],
    ['/a/doctors/jane', '/a/doctors/{id}'],
    ['/a/birthdays/19900412', '/a/birthdays/{id}'],
  ])('sees what is a value in %s', (path, expected) => {
    expect(urlsOf([path])).toEqual([B + expected]);
  });

  it('names a shape', () => {
    expect(apiShape(`${B}/api/items/7?x=1`)).toBe(`${B}/api/items/{}`);
    expect(apiShape(`${B}/api/items/{itemId}`)).toBe(`${B}/api/items/{}`);
    expect(apiShape(`${B}/api/items/{itemId}.json`)).toBe(`${B}/api/items/{}.json`);
  });

  it('merges names only below a list and when answers look alike', () => {
    const products = ['/api/products/red-shoe', '/api/products/blue-hat', '/api/products/cap'].map((path) => get(path, 'product'));
    const urls = (calls: ApiCall[], lists?: string[]) => groupApiCalls(calls, lists).map(({ url }) => url.slice(B.length));
    const list = { ...get('/api/products/?page=2'), isList: true };
    expect(urls([list, ...products])).toEqual(['/api/products/', '/api/products/{id}']);
    expect(urls(products, [`${B}/api/products?page=1`])).toEqual(['/api/products/{id}']);
    expect(urls(products, [`${B}/api/products.json`])).toEqual(['/api/products/{id}']);
    expect(urls(products)).toHaveLength(3);
    expect(urls([list, ...products.slice(1)])).toHaveLength(3);
    expect(urls([list, ...products.map(({ shape: _, ...call }) => call)])).toHaveLength(4);
    const reviews = products.map((call) => ({ ...call, url: `${call.url}/reviews` }));
    expect(urls([list, ...reviews])).toEqual(['/api/products/', '/api/products/{id}/reviews']);
    const versions = ['/api/v1/items', '/api/v2/items', '/api/v3/items'].map((path) => get(path, 'item'));
    expect(urls(versions, [`${B}/api`])).toHaveLength(3);
  });

  it('sees one address with and without a slash at the end', () => {
    expect(urlsOf(['/api/items', '/api/items/'])).toEqual([`${B}/api/items`]);
    expect(urlsOf(['/api/items/3/', '/api/items/4'])).toEqual([`${B}/api/items/{id}/`]);
    expect(apiShape(`${B}/api/items/`)).toBe(apiShape(`${B}/api/items`));
    expect(coversApi(get('/api/items/'), get('/api/items'))).toBe(true);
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

  it.each<[boolean, string, string, unknown?]>([
    ...['/api/items', '/api/items?page=2', '/api/search?q=how+to+delete', `/graphql?query=${encodeURIComponent('{ items { id } }')}`].map(
      (path): [boolean, string, string] => [true, 'GET', path],
    ),
    ...[
      ...['/api/items/5/delete', '/api/rpc?action=delete&id=5', '/api/cart/add?id=5', '/logout', '/graphql', '/graphql?id=5'],
      ...['/graphql?query=mutation{deleteAll}', '/graphql?query={a}&query=mutation{deleteAll}', '/graphql?query={a}&operationName=DeleteAll'],
    ].map((path): [boolean, string, string] => [false, 'GET', path]),
    ...[
      ...['search', 'search/', 'search.json', 'items/query', 'product-search', 'product_lookup', 'getItems', 'get-items', 'list', 'listUsers'],
      ...['searchProducts', 'search/{id}', 'autocomplete', 'users/search'],
    ].map((path): [boolean, string, string] => [true, 'POST', `/api/${path}`]),
    ...[
      ...['mailing-list', 'wish-list/5', 'shopping-list/items', 'list/5/items', 'list/5', 'price-list/order', 'saved-search', 'savedSearch'],
      ...['recent-search', 'my-search', 'search-alerts', 'searchAlerts', 'searchHistory', 'browse-history', 'query-saved', 'widget', 'orders'],
      ...['todo-get', 'search/delete', 'orders?action=search'],
    ].map((path): [boolean, string, string] => [false, 'POST', `/api/${path}`]),
    [true, 'POST', '/api/search', { q: 'delete', type: 'product', kind: 'lamp', in_stock: true }],
    [false, 'POST', '/api/search', { type: 'delete', id: 5 }],
    [false, 'POST', '/api/search', { event: 'purchase' }],
    [false, 'POST', '/api/search', { filter: { eventType: 'cancel' } }],
    [false, 'POST', '/api/search', { q: 'lamp', save: true }],
    [false, 'POST', '/api/search', 'q=lamp&type=delete'],
    [false, 'PUT', '/api/search', { q: 'lamp' }],
  ])('repeats only what clearly reads: %s %s %s %j', (isRead, method, path, body = { q: 'lamp' }) => {
    const requestBody = typeof body === 'string' ? body : JSON.stringify(body);
    const api = { ...get(path), method, statusCode: 200, contentType: 'application/json' };
    expect(isRepeatable(method === 'GET' ? api : { ...api, requestBody })).toBe(isRead);
  });

  it('adds suggestions once', () => {
    const found = [entry('/a'), entry('/b/{id}')];
    expect(addSuggestions([], found, siteWith())).toEqual({ kept: found, added: 2, alreadyKnown: 0, notKept: 0 });
    expect(addSuggestions(found, found, siteWith())).toEqual({ kept: found, added: 0, alreadyKnown: 2, notKept: 0 });
    expect(addSuggestions([], found, siteWith(found))).toMatchObject({ kept: [], alreadyKnown: 2 });
    const tool = { sourceMode: 'json_api', method: 'GET', urlTemplate: `${B}/b/{id}?page=2` } as ToolSpec;
    expect(addSuggestions([], found, { ...siteWith(), tools: [tool] })).toMatchObject({ kept: [found[0]], alreadyKnown: 1 });

    const published = Array.from({ length: 40 }, (_, at) => entry(`/published${at}`, { source: 'published' }));
    const many = Array.from({ length: 45 }, (_, at) => entry(`/recorded${at}`));
    expect(addSuggestions([], many, siteWith(published))).toEqual({
      kept: many.slice(0, 40),
      added: 40,
      alreadyKnown: 0,
      notKept: 5,
    });
  });

  it('keeps a fixed address beside the pattern found with it', () => {
    const found = [entry('/items/{id}'), entry('/items/featured'), entry('/items/featured')];
    expect(addSuggestions([], found, siteWith())).toMatchObject({ added: 2 });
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
    ['query X { deleteUser(id: 5) { id } }', false],
    ['{ a: removeItem { id } }', false],
    ['query DeleteAll { a }', false],
    ['query A { a } query runJob { b }', false],
    ['{ a ...F } fragment F on Query { clearCart }', false],
    ['{ order(where: { delete: true }) { cancelReason } }', true],
    ['fragment F on Order { cancelReason } query A { order { ...F } }', true],
    ['{ claims { id } releases { id } archive { id } getClaim { id } }', true],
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
    ['a query with a number', graphql('{ user(id: 12) { id } }'), unused('values are written into the query')],
    ['a query with a bare word', graphql('{ user(name: jane) { id } }'), unused('values are written into the query')],
    ['a query with a nested value', graphql('{ user(where: { born: [{ y: 1990 }] }) { id } }'), unused('values are written into the query')],
    ['a query with a default', graphql('query A($id: ID = 48213) { user(id: $id) { id } }'), unused('values are written into the query')],
    ['a query with harmless words', graphql('query A($id: [ID!]!, $n: Int) @live { user(id: $id, in: { n: $n, all: true, x: null }) { id } }'), { kind: 'api' }],
    ['a long query', graphql(`{ a ${'b '.repeat(9000)} }`), unused('request over 16 KB')],
    ['a query named like a change', graphql('query GetAndDelete { a }'), unused('may change data')],
    ['GraphQL in an address', seen('/graphql?query=%7Ba%7D'), unused('GraphQL in the address')],
    ['GraphQL in another address', seen('/api?query=%7Ba%7D'), unused('GraphQL in the address')],
    ['a stored query in an address', seen('/api?operationName=Items&extensions=x'), unused('GraphQL in the address')],
    ['a search for a word', seen('/api?query=a'), { kind: 'api' }],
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
      suggested(graphql('# signed in as "carol"\nquery Mine { orders { id } } # carol', { hiv: true, height: 182 })),
      suggested(seen('/api/list?uid=571913&view=dave&op=3&year=1990&pregnant=true&fields=dave&first=dave')),
      suggested(seen('/api/clients/482913')),
    ]);
    for (const secret of [
      ...['alice', 'jane', token, 'pregnancy', '54.77', '90210', '48151', 'SECRET', 'bob', '123456', 'Lamp'],
      ...['carol', '"hiv":true', '182', '571913', 'dave', 'op=3', '1990', 'pregnant=true', '482913'],
    ]) {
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
    const search = suggested(graphql(query, { text: 'red shoes', first: 10, after: 'xyz', wide: true, none: null }));
    expect(search).toMatchObject({
      method: 'POST',
      isGraphql: true,
      graphqlOperationName: 'Search',
      graphqlVariables: { first: 10, after: null, none: null },
      params: [
        { name: 'text', in: 'variable', type: 'string', required: true, queryParamName: 'text' },
        { name: 'wide', in: 'variable', type: 'boolean', required: true, queryParamName: 'wide' },
      ],
    });
    expect(JSON.parse(search.requestBody!)).toEqual({ query, variables: { first: 10, after: null, none: null } });

    expect(suggest([graphql(query, { filter: { name: 'jane' } })])).toEqual({ unused: expect.any(String) });
    expect(suggest([graphql(query, { filter: { ids: ['a'.repeat(9)] } })])).toEqual({ unused: expect.any(String) });
    expect(suggest([graphql(query, { filter: { sort: 'price', limit: 20 } })])).toMatchObject({
      graphqlVariables: { filter: { sort: 'price', limit: 20 } },
    });
  });

  it('names an operation without a name after its first field', () => {
    expect(suggested(graphql('{ list: items { id } }')).graphqlOperationName).toBe('items');
    expect(suggested(graphql('query A { a } query B { b }', {}, { operationName: 'B' }))).toMatchObject({
      graphqlOperationName: 'B',
      requestBody: expect.stringContaining('"operationName":"B"'),
    });
  });

  it('keeps apart what only shares an envelope or a kind', () => {
    const grouped = (answers: [string, unknown][]) =>
      groupApiCalls(answers.map(([path, answer]) => summarizeCall(seen(path), answer) as RecordedCall)).map(({ url }) =>
        url.slice(B.length),
      );
    const names = ['/api/profile', '/api/settings', '/api/stats', '/api/news'];
    expect(grouped(names.map((path, at) => [path, { status: 'ok', message: '', data: { [`a${at}`]: 1 } }]))).toEqual(names);
    const post = { id: 1, date: 'x', slug: 'x', title: {} };
    const kinds = ['/wp/v2/posts', '/wp/v2/pages', '/wp/v2/media'];
    expect(grouped(kinds.map((path) => [path, [post, post]]))).toEqual(kinds);
    const slugs = ['red', 'blue', 'cap'].map((slug): [string, unknown] => [`/wp/v2/posts/${slug}`, { data: post }]);
    expect(grouped([['/wp/v2/posts', { result: { items: [] }, total: 0 }], ...slugs])).toEqual(['/wp/v2/posts', '/wp/v2/posts/{id}']);
    const orders = ['a', 'b', 'c'].map((name): [string, unknown] => [`/x/${name}`, { data: { id: 1, total: 2, items: [post] } }]);
    expect(grouped([['/x', { data: { id: 1, tags: [post] } }], ...orders])).toHaveLength(4);
  });

  it('knows where the items are', () => {
    const at = (path: string, answer: unknown) => (suggest([seen(path)], answer) as CapturedApiEndpoint).itemsJsonPath;
    const tags = { name: 'Lamp', tags: [{ id: 1 }, { id: 2 }] };
    expect(at('/api/items', { data: ITEMS })).toBe('data.items');
    expect(at('/api/items/3', tags)).toBe('$');
    expect(at('/api/shops/3', ITEMS)).toBe('items');
    expect(at('/api/status', { up: true })).toBe('$');
    expect(at('/api/find', { data: { items: [] } })).toBe('data.items');
    expect(at('/api/find', { data: { lamps: [], total: 0 } })).toBe('data.lamps');
    expect(at('/api/find', { result: [] })).toBe('result');
    expect(at('/api/status', { up: true, alerts: [] })).toBe('$');
  });

  it('names the fields and places a tool would hold', () => {
    const item = { id: 1, owner: { name: 'Jane' }, tags: ['x'], none: null };
    const answer = { groups: { lamps: [item, { id: 2, extra: 1 }] }, paging: { next: '/api/groups?page=2' } };
    expect(suggest([seen('/api/groups')], answer)).toMatchObject({
      itemsJsonPath: 'groups.lamps',
      sampleKeys: ['id', 'owner.name', 'tags', 'extra'],
      pagePaths: ['paging.next'],
    });
    const single = suggest([seen('/api/shops/3')], { name: 'Lamp shop', tags: [{ id: 1 }, { id: 2 }] });
    expect(single).toMatchObject({ itemsJsonPath: '$', sampleKeys: ['name'] });
    expect(single).not.toHaveProperty('pagePaths');
    expect(suggest([seen('/api/find')], { data: { items: [] } })).not.toHaveProperty('sampleKeys');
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
    [{ 'user-88125': {} }, true],
    [{ '1990-04-12': {} }, true],
    [{ '+447700': {} }, true],
    [{ 'jane%40x.test': {} }, true],
    [{ nextPageToken: 'abcdefgh1', items: [] }, false],
    [{ nextToken: 'abcdefgh1', max_tokens: 5, author: 'Jane Doe the first' }, false],
    [{ address_1: 'x', addressLine1Formatted: 'x', thumbnail320x240Url: 'x' }, false],
    [{ image_1920: 'x', iso_3166_1: 'GB', revenue2024: 1 }, false],
    [{ user48151: {} }, true],
    [{ 'visits_1990-04-12': 1 }, true],
    [{ 'visits_12.4.1990': 1 }, true],
    [{ '0771-234-5678': {} }, true],
    [{ '2024-01': 1 }, true],
  ])('refuses telling answers: %.60j', (answer, isRefused) => {
    expect('unused' in summarizeCall(seen('/api/a'), answer)).toBe(isRefused);
  });

  it.each(['"\\', '"""\\', '\\"""', '"\n'])('checks 500 queries full of %j quickly', (filler) => {
    const call = graphql(`query Q { a(x: ${filler.repeat(Math.floor(15_000 / JSON.stringify(filler).length))}) }`);
    const started = performance.now();
    for (let at = 0; at < 500; at++) judgeCall(call, B, []);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(judgeCall(call, B, [])).toMatchObject({ kind: 'unused' });
  });

  it('stays small and quick whatever the page sends', () => {
    const started = performance.now();
    for (let at = 0; at < 2000; at++) groupApiCalls([get(`/user${'/info'.repeat(390)}`)]);
    const names = Array.from({ length: 300 }, (_, at) => `p${at}=1`).join('&');
    const many = suggested(seen('/api/a'), seen(`/api/a?${names}`, { headers: Object.fromEntries(Array.from({ length: 50 }, (_, at) => [`x-${at}a`, 'v'])) }));
    expect(many.params).toHaveLength(20);
    expect(many.leftOut).toHaveLength(10);
    const required = Array.from({ length: 30 }, (_, at) => `p${at}=some+text`).join('&');
    expect(suggest([seen(`/api/a?${required}`)])).toEqual({ unused: 'needs too many values' });
    const wide = { ['k'.repeat(900_000)]: Object.fromEntries(Array.from({ length: 50_000 }, (_, at) => [`a${at}`, [{}]])) };
    expect(summarizeCall(seen('/api/a'), { a: { b: { c: wide } } })).toHaveProperty('unused');
    for (const filler of ['\n', '#', '"', '\\"""', '{ ', 'query ', '} {', 'a:']) {
      const document = `{ a ${filler.repeat(Math.floor(15_000 / (JSON.stringify(filler).length - 2)))} }`;
      expect(judgeCall(graphql(document), B, [])).not.toEqual(unused('request over 16 KB'));
    }
    const names2000 = Array.from({ length: 2000 }, (_, at) => seen(`/api/a?p${at}=1&${names}`));
    expect(suggested(seen('/api/a'), ...names2000).queryParams).toHaveLength(20);
    const calls = Array.from({ length: 2000 }, (_, at) => ({ ...get(`/${'a/'.repeat(27)}${'n'.repeat(at % 99)}x/b`, 'k'.repeat(1000)), isList: true }));
    expect(groupApiCalls(calls, calls.map(({ url }) => url))).toHaveLength(99);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it('tells the tools of unnamed queries apart', () => {
    const items = suggested(graphql('{ items { id name } }'));
    const desks = suggested(graphql('{ desks { id name } }'));
    const tool = {
      name: 'list_items',
      sourceMode: 'json_api',
      method: 'POST',
      isGraphql: true,
      urlTemplate: items.url,
      requestBodyTemplate: JSON.parse(items.requestBody!),
    } as ToolSpec;
    expect(findApiTool({ tools: [tool] }, items)).toBe(tool);
    expect(findApiTool({ tools: [tool] }, desks)).toBeUndefined();
  });
});

interface DrivenPage {
  goto(url: string): Promise<unknown>;
  fill(selector: string, value: string): Promise<void>;
  click(selector: string): Promise<void>;
  waitForURL(url: string): Promise<void>;
  waitForSelector(selector: string): Promise<unknown>;
  evaluate<T, A>(run: (arg: A) => T | Promise<T>, arg: A): Promise<T>;
  close(): Promise<void>;
}

describe('recording a session', { timeout: 60_000 }, () => {
  const ITEMS_QUERY = 'query Items { items { id name price } }';
  const SEARCH_QUERY = 'query Search($text: String) { items(text: $text) { id name price } }';
  const BUY = 'mutation Buy { buy { ok } }';

  let web: RecordedSite;
  let partner: RecordedSite;
  let dataDir: string;
  let store: BlueprintStore;
  let vault: SessionVault;
  let app: UnlatchApp;
  let server: http.Server;
  let base: string;
  let opened: VisibleBrowser;
  let openBrowser: typeof openVisibleBrowser;

  const page = () => opened.page as unknown as DrivenPage;
  const load = async () => (await store.getSite('shop'))!;
  const call = async (method: string, route: string, body?: object) => {
    const response = await fetch(`${base}/api/${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const recording = (method: string, action = '', body?: object) => call(method, `sites/shop/recording${action}`, body);
  const start = async (body?: object) => {
    const started = await recording('POST', '', body);
    expect(started).toMatchObject({ status: 200, body: { recording: { state: 'recording' } } });
    await page().waitForSelector('li');
  };
  const stop = async () => {
    const stopped = await recording('POST', '/stop');
    expect(stopped.status).toBe(200);
    return stopped.body as { recording: RecordingStatus; suggestions: CapturedApiEndpoint[] };
  };
  const send = (address: string, body?: object) =>
    page().evaluate(
      async ({ address, body }) => {
        const init = body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
        await (await fetch(address, init)).text();
      },
      { address, body },
    );
  const signIn = async (home = web.url) => {
    await page().goto(`${home}/login`);
    await page().fill('[name=password]', 'MARKER-PASSWORD');
    await page().click('button');
    await page().waitForSelector('li');
  };
  const add = (api: Partial<CapturedApiEndpoint>, params?: object) =>
    call('POST', 'sites/shop/tools/from-api', {
      apiUrl: api.url,
      method: api.method,
      operation: api.graphqlOperationName,
      params,
    });
  const own = () => web.requests.filter(({ agent }) => agent.startsWith('unlatch/'));
  const until = async (isDone: () => Promise<boolean>) => {
    for (let tries = 0; tries < 100 && !(await isDone()); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await isDone()).toBe(true);
  };
  const finished = async () => (await recording('GET')).body.recording as RecordingStatus;
  const suggestions = async () => (await recording('GET')).body.suggestions as CapturedApiEndpoint[];
  const filesText = () =>
    (fs.readdirSync(dataDir, { recursive: true }) as string[])
      .map((name) => path.join(dataDir, name))
      .filter((file) => fs.statSync(file).isFile())
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');

  const listen = async (options: { maxMs?: number; loginWaitMs?: number } = {}) => {
    app = createApp({
      store,
      sessionVault: vault,
      allowLocalhost: true,
      openBrowser: (given) => openBrowser(given),
      recordingLimits: options,
    });
    server = http.createServer(app.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  const close = async () => {
    await app.close();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  };
  const restart = async (options: { maxMs?: number; loginWaitMs?: number }) => {
    await close();
    await listen(options);
  };

  beforeAll(async () => {
    [web, partner] = await Promise.all([startRecordedSite(), startRecordedSite()]);
  });

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unlatch-recording-'));
    store = createBlueprintStore(dataDir);
    vault = createSessionVault(dataDir);
    openBrowser = async (options) => (opened = await openVisibleBrowser({ ...options, headless: true }));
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
    await listen();
    web.requests.length = 0;
  });

  afterEach(async () => {
    await close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await closeHeadlessBrowser();
    await Promise.all([web.close(), partner.close()]);
  });

  it('records what the page calls', async () => {
    await start();
    for (const address of ['/api/items/1', '/api/items/2', '/api/hop', '/api/missing']) await send(address);
    await send('/graphql', { query: ITEMS_QUERY });
    await send('/graphql', { query: SEARCH_QUERY, variables: { text: 'Lamp' } });
    await until(async () => (await finished()).apis === 4);
    const startedAt = performance.now();
    const { recording: result, suggestions: found } = await stop();
    expect(performance.now() - startedAt).toBeLessThan(3_000);
    expect(result).toMatchObject({ state: 'finished', endedBy: 'studio', apis: 4, added: 4, alreadyKnown: 0, unused: [] });
    const known = found.map(({ url, source, graphqlOperationName }) => [url, source, graphqlOperationName]);
    expect(known).toHaveLength(4);
    expect(known).toEqual(
      expect.arrayContaining([
        [`${web.url}/api/items`, 'recorded', undefined],
        [`${web.url}/api/items/{id}`, 'recorded', undefined],
        [`${web.url}/graphql`, 'recorded', 'Items'],
        [`${web.url}/graphql`, 'recorded', 'Search'],
      ]),
    );
    expect(await suggestions()).toEqual(found);
    expect((await load()).capturedApis).toBeUndefined();
  });

  it('counts pop-ups and reads each address once', async () => {
    await start();
    await page().evaluate(() => void window.open('/'), undefined);
    await until(async () => (await finished()).calls >= 2);
    await send('/api/huge');
    const { recording: result } = await stop();
    expect(result).toMatchObject({ added: 1, unused: [{ method: 'GET', path: '/api/huge', reason: 'answer too large' }] });
  });

  it('loses no answer silently when the page moves on', async () => {
    await start();
    const names = [...'abcdefghijklmnopqrst'].map((letter) => `/any/w${letter}q`);
    await page().evaluate(async (addresses) => {
      await Promise.all(addresses.map(async (address) => (await fetch(address)).text()));
    }, names);
    await page().goto(`${web.url}/login`);
    const { recording: result, suggestions: found } = await stop();
    const lost = result.unused.filter(({ reason }) => reason === MOVED_ON);
    const seenPaths = [...lost.map(({ path: address }) => address), ...found.map(({ url }) => new URL(url).pathname)];
    expect(seenPaths.sort()).toEqual([...names, '/api/items']);
  });

  it('names an answer it could not read', async () => {
    const opens = openBrowser;
    openBrowser = async (options) => {
      const window = await opens(options);
      const { context } = window;
      const listen = context.on.bind(context) as (event: string, listener: (request: VisibleRequest) => void) => void;
      context.on = ((event: string, listener: (request: VisibleRequest) => void) =>
        listen(event, (request) => {
          if (event === 'requestfinished' && /wa|items.2/.test(request.url())) {
            const response = request.response.bind(request);
            request.response = async () => ({ ...(await response())!, status: () => 200, headers: () => ({ 'content-type': 'application/json' }), body: () => Promise.reject(new Error('gone')) });
          }
          listener(request);
        })) as typeof context.on;
      return window;
    };
    await start();
    for (const address of ['/any/wa', '/any/wa', '/api/items/2', '/api/items/3']) await send(address);
    expect((await stop()).recording).toMatchObject({
      apis: 2,
      unused: [{ method: 'GET', path: '/any/wa', reason: MOVED_ON }],
    });
  });

  it('repeats nothing', async () => {
    await start();
    await signIn();
    await send('/graphql', { query: BUY });
    await send('/api/orders', { item: 3 });
    const { recording: result, suggestions: found } = await stop();
    expect(result.unused).toEqual([
      { method: 'POST', path: '/graphql', reason: 'not clearly a read-only query' },
      { method: 'POST', path: '/api/orders', reason: 'may change data' },
    ]);
    expect(found.map(({ url }) => url)).toEqual([`${web.url}/api/items`]);
    const posts = web.requests.filter(({ method }) => method === 'POST').map(({ path: address }) => address);
    expect(posts).toEqual(['/login', '/graphql', '/api/orders']);
    expect(own()).toEqual([]);
  });

  it('leaves no trace of private data', async () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    );
    await start();
    await signIn();
    await page().fill('[name=note]', 'MARKER-NOTE');
    await page().click('#order button');
    await page().fill('[name=q]', 'MARKER-SEARCH');
    await page().click('#search button');
    await send('/api/orders/88123');
    await send('/graphql', { query: SEARCH_QUERY, variables: { text: 'MARKER-VARIABLE' } });
    await until(async () => (await finished()).apis === 3);
    const { recording: result, suggestions: found } = await stop();
    expect(result.added).toBe(3);
    expect((await recording('POST', '/login', { save: true })).status).toBe(200);
    const orders = found.find(({ url }) => url.includes('/api/orders/'))!;
    const added = await add(orders);
    expect(added.status).toBe(201);

    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/shop`)));
    const seenAnywhere = JSON.stringify([
      filesText(),
      logged.map(({ mock }) => mock.calls),
      added.body,
      await call('GET', 'sites/shop'),
      await recording('GET'),
      await client.readResource({ uri: 'site://shop/spec' }),
      await call('GET', 'sites/shop/export-bundle'),
    ]);
    await client.close();
    for (const spy of logged) spy.mockRestore();
    expect(web.requests.some(({ body }) => body.includes('MARKER-NOTE'))).toBe(true);
    expect(seenAnywhere).not.toContain('MARKER');
  });

  it('writes no recorded suggestion to disk', async () => {
    const { mock: events } = vi.spyOn(app.eventBus, 'emit');
    const { version } = await load();
    await start();
    for (const address of [
      ...['/users/MARKER', '/MARKERA/list', '/search/MARKER', '/items;user=MARKER', "/Customers('MARKER')", '/x/MARKERB'],
      ...['/a?q=MARKER', '/b?MARKER=1', '/c?view=MARKER', '/d?action=MARKER', '/e?sort=MARKER', '/keyed'],
    ]) {
      await send(`/any${address}`);
    }
    await send('/any/notes/MARKER?x=MARKER', {});
    for (const query of [
      `# MARKER\n${ITEMS_QUERY}`,
      '{ items(text: MARKER) { id } }',
      '{ items(text: "MARKER") { id } }',
      'query MARKER { items { MARKER: id name } }',
    ]) {
      await send('/graphql', { query });
    }
    await send('/graphql', { query: SEARCH_QUERY, variables: { text: 'MARKER', MARKER: true } });
    const { suggestions: found } = await stop();
    expect(found.length).toBeGreaterThan(12);
    expect(JSON.stringify(found)).toContain('MARKER');
    expect((await load()).version).toBe(version);
    const everywhere = async () => {
      const client = new Client({ name: 'test', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/shop`)));
      const texts = [
        filesText(),
        events.calls,
        await client.readResource({ uri: 'site://shop/spec' }),
        await client.listTools(),
        ...(await Promise.all(
          ['sites', 'sites/shop', 'sites/shop/openapi.json', 'sites/shop/export-bundle', 'v1/shop'].map((route) => call('GET', route)),
        )),
      ];
      await client.close();
      return JSON.stringify(texts);
    };
    expect(await everywhere()).not.toContain('MARKER');
    const plain = found.find(({ url }) => url === `${web.url}/api/items`)!;
    expect((await add(plain)).status).toBe(201);
    expect(await everywhere()).not.toContain('MARKER');
    for (const api of found) {
      await call('DELETE', 'sites/shop/apis', { apiUrl: api.url, method: api.method, operation: api.graphqlOperationName });
    }
    expect(await suggestions()).toEqual([]);
    expect(await everywhere()).not.toContain('MARKER');
  });

  it('saves the login only when told', async () => {
    await start();
    await signIn(partner.url.replace('127.0.0.1', 'localhost'));
    await signIn();
    expect((await stop()).recording.askAboutLogin).toBe(true);
    expect(await vault.loadSession('site_shop')).toBeUndefined();
    expect(await recording('POST', '/login', { save: true })).toMatchObject({
      status: 200,
      body: { recording: { askAboutLogin: false } },
    });
    const saved = await vault.loadSession('site_shop');
    expect(saved!.cookies).toMatchObject([{ name: 'sid', domain: '127.0.0.1', httpOnly: true }]);
    expect((await recording('POST', '/login', { save: true })).status).toBe(409);

    await vault.deleteSession('site_shop');
    await start();
    await signIn();
    expect((await stop()).recording.askAboutLogin).toBe(true);
    expect((await recording('POST', '/login', { save: false })).body.recording.askAboutLogin).toBe(false);
    expect(await vault.loadSession('site_shop')).toBeUndefined();

    await restart({ loginWaitMs: 50 });
    await start();
    await signIn();
    await stop();
    await until(async () => !(await finished()).askAboutLogin);
    expect(await recording('POST', '/login', { save: true })).toMatchObject({ status: 409 });
    expect(await vault.loadSession('site_shop')).toBeUndefined();
  });

  it('asks about a login only after one', async () => {
    const isAsked = async () => (await stop()).recording.askAboutLogin;
    await start();
    await page().goto(`${web.url}/signin`);
    await page().fill('[name=password]', 'x');
    await page().click('button');
    await page().waitForSelector('li');
    expect(await isAsked()).toBe(true);

    await start();
    await page().goto(`${web.url}/logout`);
    await page().waitForSelector('li');
    expect(await isAsked()).toBe(false);

    await store.mutateSite('shop', (site) => ({ ...site, url: `${web.url}/renewing` }), {});
    await start();
    for (let visit = 0; visit < 2; visit++) {
      await page().goto(`${web.url}/renewing`);
      await page().waitForSelector('li');
    }
    await page().goto(`${web.url}/login`);
    expect(await isAsked()).toBe(false);

    await start();
    await page().goto(`${web.url}/auth/back`);
    await page().waitForSelector('li');
    expect(await isAsked()).toBe(true);
  });

  it('forgets a finished result but not its suggestions', async () => {
    await start();
    expect((await recording('DELETE')).status).toBe(409);
    await signIn();
    const { suggestions: found } = await stop();
    expect(await recording('DELETE')).toEqual({ status: 200, body: { recording: null, suggestions: found } });
    expect((await recording('GET')).body).toEqual({ recording: null, suggestions: found });
    expect((await recording('POST', '/login', { save: true })).status).toBe(404);
    expect(await vault.loadSession('site_shop')).toBeUndefined();
    expect((await recording('DELETE')).status).toBe(404);
  });

  const login = {
    cookies: [{ name: 'sid', value: 'MARKER-COOKIE', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true }],
    origins: [],
  };

  it('opens signed in with a saved login', async () => {
    await vault.saveSession('site_shop', login);
    await start();
    expect(web.requests[0]).toMatchObject({ path: '/', cookie: 'sid=MARKER-COOKIE' });
    expect((await stop()).recording.askAboutLogin).toBe(false);
  });

  it('adds a private API as a tool', async () => {
    const { version } = await load();
    await start();
    await signIn();
    await send('/api/orders/88123');
    const api = (await stop()).suggestions.find(({ url }) => url.includes('/api/orders/'))!;
    expect((await load()).version).toBe(version);
    expect(await add(api)).toMatchObject({ status: 422, body: { error: expect.stringContaining('session') } });
    await vault.saveSession('site_shop', login);
    web.requests.length = 0;
    const { status, body } = await add(api);
    expect(status).toBe(201);
    expect(body.site.version).toBe(version + 1);
    expect(body.site.capturedApis).toBeUndefined();
    expect(await suggestions()).toContainEqual(api);
    expect(web.requests).toMatchObject([{ path: '/api/orders/88123', cookie: 'sid=MARKER-COOKIE' }]);
    const { fields, params } = body.tool as ToolSpec;
    expect(params).toMatchObject([{ name: 'id', defaultValue: '88123' }]);
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.every(({ fingerprint }) => fingerprint.sampleValues.length === 0)).toBe(true);
  });

  it('adds one operation at a time', async () => {
    await start();
    await send('/graphql', { query: ITEMS_QUERY });
    await send('/graphql', { query: SEARCH_QUERY, variables: { text: 'red shoes' } });
    const search = (await stop()).suggestions.find(({ graphqlOperationName }) => graphqlOperationName === 'Search')!;
    web.requests.length = 0;
    expect(await add(search)).toMatchObject({ status: 422, body: { error: 'Give an example value for: text' } });
    expect(web.requests).toEqual([]);
    const { status, body } = await add(search, { text: 'Lamp' });
    expect(status).toBe(201);
    expect(body).not.toHaveProperty('promotedApi');
    expect(JSON.parse(web.requests[0].body)).toMatchObject({ query: SEARCH_QUERY, variables: { text: 'Lamp' } });

    web.requests.length = 0;
    const answer = await call('POST', `v1/shop/${body.tool.name}`, { text: 'Desk' });
    expect(answer.body.data).toMatchObject([{ name: 'Desk' }]);
    expect(JSON.parse(web.requests[0].body)).toMatchObject({ query: SEARCH_QUERY, variables: { text: 'Desk' } });
  });

  it('saves only the fields and places it showed', async () => {
    await start();
    await send('/any/shown');
    const api = (await stop()).suggestions.find(({ url }) => url.endsWith('/shown'))!;
    expect(api).toMatchObject({ itemsJsonPath: 'groups.lamps', sampleKeys: ['id', 'name'] });
    expect(await add(api)).toMatchObject({ status: 422, body: { error: 'The answer does not look like the recorded one. Record again.' } });
    const { status, body } = await add(api);
    expect(status).toBe(201);
    expect(body.tool.fields.map(({ jsonPath }: { jsonPath: string }) => jsonPath)).toEqual(['id', 'name']);
    expect(JSON.stringify(body.tool)).not.toContain('MARKER');
  });

  it('refuses to add a change', async () => {
    const post = (change: object, body: object) =>
      entry('/graphql', { method: 'POST', url: `${web.url}/graphql`, isGraphql: true, requestBody: JSON.stringify(body), ...change });
    const changes = [
      entry('', { method: 'DELETE', url: `${web.url}/api/items/3` }),
      entry('', { method: 'POST', url: `${web.url}/api/orders`, requestBody: '{"item":3}' }),
      post({ graphqlOperationName: 'Buy' }, { query: BUY }),
      post({ graphqlOperationName: 'DeleteAll' }, { query: 'query DeleteAll { items { id } }' }),
      post({ graphqlOperationName: 'Items' }, { query: ITEMS_QUERY, operationName: 'DeleteAll' }),
    ];
    await store.mutateSite('shop', (site) => ({ ...site, capturedApis: changes.map((api) => ({ ...api, source: 'published' })) }), {});
    for (const api of changes) {
      expect(await add(api)).toMatchObject({ status: 422, body: { error: 'Only reading calls can become tools' } });
    }
    expect(web.requests).toEqual([]);
  });

  it('refuses values that change data on later calls', async () => {
    await start();
    for (const address of ['/rpc?action=list', '/mode?op=3', '/jobs/12', '/jobs/12/last', '/jobs/13/tail', '/jobs/14/head', '/lamps?type=red']) {
      await send(`/any${address}`);
    }
    const { suggestions: found } = await stop();
    const values: Record<string, string> = { op: '3', type: 'red' };
    const tools: Record<string, string> = {};
    for (const api of found) {
      const asked = Object.fromEntries((api.params ?? []).map(({ name, defaultValue }) => [name, defaultValue ?? values[name] ?? 'log']));
      const { status, body } = await add(api, asked);
      expect(status).toBe(201);
      tools[['rpc', 'mode', 'jobs', 'lamps'].find((name) => api.url.includes(`/${name}`) && !api.url.endsWith('/{id}')) ?? 'other'] = body.tool.name;
      if (api.url.includes('action=list')) expect(body.tool.params.map(({ name }: { name: string }) => name)).not.toContain('action');
    }
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/shop`)));
    const sent = async (tool: string, params: Record<string, unknown>) => {
      web.requests.length = 0;
      await call('POST', `v1/shop/${tools[tool]}`, params);
      await client.callTool({ name: tools[tool], arguments: params });
      return web.requests.map(({ path: address }) => address);
    };
    expect(new Set(await sent('rpc', { action: 'delete' }))).not.toContain('/any/rpc?action=delete');
    for (const op of ['delete', '4', 'x']) expect(await sent('mode', { op })).toEqual([]);
    expect(await sent('mode', { op: '3' })).toContain('/any/mode?op=3');
    expect(await sent('mode', {})).toContain('/any/mode?op=3');
    for (const type of ['blue', 'Clear glass', 'transfer', 'Grant']) expect((await sent('lamps', { type })).length).toBeGreaterThan(0);
    for (const word of [
      ...['delete', 'Delete', 'delete ', 'delete.json', '%64elete', 'delete/', 'delete;x=1', 'delete?x=1', 'deleteAll', 'delete_all'],
      ...['run', 'refund'],
    ]) {
      expect([word, await sent('jobs', { id: '12', id2: word })]).toEqual([word, []]);
    }
    for (const word of ['run-4', 'tail', 'how-to-delete-files']) {
      expect(await sent('jobs', { id: '12', id2: word })).toContain(`/any/jobs/12/${word}`);
    }
    await client.close();
  });

  it('ends once when the window closes while Stop is pressed twice', async () => {
    await start();
    await Promise.all([page().close(), recording('POST', '/stop'), recording('POST', '/stop')]);
    expect((await finished()).added).toBe(1);
    expect(await suggestions()).toHaveLength(1);
  });

  it('ends by itself after a while', async () => {
    await restart({ maxMs: 1_500 });
    await start();
    await send('/api/items/1');
    await until(async () => (await finished()).state === 'finished');
    expect(await finished()).toMatchObject({ endedBy: 'time', added: 2 });
  });

  it('ends when the last window closes', async () => {
    await start();
    await signIn();
    await page().close();
    await until(async () => (await finished()).state === 'finished');
    expect(await finished()).toMatchObject({ endedBy: 'window', added: 1, askAboutLogin: true });
  });

  it('keeps the finds when the browser goes away', async () => {
    await start();
    await send('/graphql', { query: ITEMS_QUERY });
    await until(async () => (await finished()).apis === 2);
    void (opened.browser as unknown as { close(): Promise<void> }).close();
    await until(async () => (await finished()).state === 'finished');
    expect(await finished()).toMatchObject({ endedBy: 'crash', added: 2, askAboutLogin: false });
  });

  it('adds to the finds until the server stops', async () => {
    await start();
    await stop();
    await start();
    await send('/api/items/1');
    expect((await stop()).recording).toMatchObject({ added: 1, alreadyKnown: 1 });
    expect(await suggestions()).toHaveLength(2);
    await start();
    await until(async () => (await finished()).apis === 1);
    await app.close();
    expect(app.recorder.status('shop')).toMatchObject({ endedBy: 'shutdown', askAboutLogin: false });
    await expect(app.recorder.start('shop')).rejects.toThrow('shutting down');
    await restart({});
    expect((await recording('GET')).body).toEqual({ recording: null, suggestions: [] });
  });

  it('refuses a second window', async () => {
    const answers = await Promise.all([recording('POST'), recording('POST')]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)!.body.error).toBe(
      'Already recording shop. Stop that recording first.',
    );
    await stop();
    await start();
    expect((await recording('POST')).status).toBe(409);
    await stop();
  });

  it('forgets a site that is deleted', async () => {
    await start();
    await signIn();
    expect((await call('DELETE', 'sites/shop')).status).toBe(200);
    expect(opened.context.pages()).toEqual([]);
    expect(await store.listSites()).toEqual([]);
    expect((await recording('GET')).body).toEqual({ recording: null, suggestions: [] });
    expect((await recording('POST', '/login', { save: true })).status).toBe(404);
  });

  it('closes the window of a site that is deleted while it opens', async () => {
    let isOpening = false;
    openBrowser = async (options) => {
      isOpening = true;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return (opened = await openVisibleBrowser({ ...options, headless: true }));
    };
    const started = recording('POST');
    await until(async () => isOpening);
    expect((await call('DELETE', 'sites/shop')).status).toBe(200);
    await started;
    expect(opened.context.pages()).toEqual([]);
    expect(app.recorder.status('shop')).toBeUndefined();
  });

  it('says why it cannot open', async () => {
    expect(windowProblem({}, 'linux')).toContain('display');
    expect(windowProblem({ DISPLAY: ':0' }, 'linux')).toBeUndefined();
    expect(windowProblem({}, 'win32')).toBeUndefined();
    const opens = openBrowser;
    openBrowser = async () => {
      throw new Error('The window did not open\nCall log: none');
    };
    expect(await recording('POST')).toEqual({ status: 409, body: { error: 'The window did not open' } });
    openBrowser = opens;
    expect((await recording('GET')).body).toEqual({ recording: null, suggestions: [] });
    expect((await recording('POST', '/stop')).status).toBe(404);
    await start();
    await stop();
    expect((await call('POST', 'sites/unknown/recording')).status).toBe(404);
    expect((await recording('POST', '', { hosts: ['a.test', 'b.test', 'c.test', 'd.test'] })).status).toBe(400);
    expect((await recording('POST', '', { hosts: ['a.test/path'] })).status).toBe(400);
  });

  it('opens a window only for the computer it runs on', async () => {
    const remote = http.createServer((req, res) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.7' });
      app.app(req, res);
    });
    await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
    const { port } = remote.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/api/sites/shop/recording`, { method: 'POST' });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe('Open Studio on the computer that runs unlatch');
    await new Promise((resolve) => remote.close(resolve));
  });

  it('records a named host only', async () => {
    const { host } = new URL(partner.url);
    await start();
    await send(`${partner.url}/api/items/2`);
    const first = await stop();
    expect(first.recording.otherHosts).toEqual([{ host, calls: 1 }]);
    expect(first.suggestions).toHaveLength(1);
    await start({ hosts: [host] });
    await send(`${partner.url}/api/items/2`);
    const second = await stop();
    expect(second.recording).toMatchObject({ added: 1, otherHosts: [] });
    expect(second.suggestions[1].url).toBe(`${partner.url}/api/items/{id}`);
  });

  it('blocks private addresses', async () => {
    await store.mutateSite('shop', (site) => ({ ...site, allowLocalhost: false }), {});
    expect((await recording('POST')).status).toBe(403);
    expect(web.requests).toEqual([]);
  });

  it('removes a suggestion', async () => {
    const found = [entry('/a', { source: 'published' }), entry('/b', { source: undefined })];
    await store.mutateSite('shop', (site) => ({ ...site, capturedApis: found }), {});
    const remove = (apiUrl: string) => call('DELETE', 'sites/shop/apis', { apiUrl, method: 'GET' });
    expect((await remove(found[1].url)).status).toBe(404);
    expect(await remove(found[0].url)).toMatchObject({ status: 200, body: { site: { capturedApis: [{ url: found[1].url }] } } });
    expect((await remove(found[0].url)).status).toBe(404);

    await start();
    const [recorded] = (await stop()).suggestions;
    const { version } = await load();
    expect(await remove(recorded.url)).toMatchObject({ status: 200, body: { site: { version }, suggestions: [] } });
    expect(await suggestions()).toEqual([]);
    expect((await remove(recorded.url)).status).toBe(404);
    expect(await add(recorded, {})).toMatchObject({ status: 404, body: { error: 'This suggestion no longer exists' } });
  });

  it('leaves room for what repairs see', async () => {
    const tool = { id: 'tool_a', name: 'a' } as ToolSpec;
    const many = Array.from({ length: 40 }, (_, at) => entry(`/a${at}`));
    await store.saveSite({ ...(await load()), tools: [tool], capturedApis: many });
    await store.updateSiteToolAtomic('shop', 'a', () => ({ tool, capturedApis: [entry('/new', { source: undefined })] }) as never);
    expect((await load()).capturedApis).toHaveLength(41);
  });

  it('stays up when a page floods it', async () => {
    await start();
    await page().evaluate(async () => {
      const jobs = Array.from({ length: 2_500 }, (_, at) => () => fetch(`/api/items/${at}?p${at}=${'x'.repeat(at)}`));
      await Promise.all(Array.from({ length: 50 }, async () => {
        for (let job = jobs.pop(); job; job = jobs.pop()) await job().then((answer) => answer.text(), () => '');
      }));
    }, undefined);
    const askedAt = performance.now();
    await finished();
    expect(performance.now() - askedAt).toBeLessThan(1_000);
    const { recording: result, suggestions: found } = await stop();
    expect(result.calls).toBe(2_000);
    expect(found).toHaveLength(2);
    expect(result.unused.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(found).length).toBeLessThan(50_000);
  }, 60_000);

  describe('never repeats a mutation while repairing', () => {
    const item = { itemCountHint: 3, itemsJsonPath: 'data.items' };
    const post = (address: string, body: unknown): CapturedApiEndpoint => ({
      url: web.url + address,
      method: 'POST',
      statusCode: 200,
      contentType: 'application/json',
      requestBody: JSON.stringify(body),
      ...item,
    });
    const changes = ['/api/items/5/delete', '/api/rpc?action=delete&id=5', '/api/cart/add?id=5', '/logout', '/graphql?query=mutation{deleteAll}'];
    const captured = () => [
      post('/graphql', { query: BUY }),
      post('/graphql', [{ query: BUY }]),
      post('/graphql', { operationName: 'Buy', extensions: { persistedQuery: {} } }),
      post('/api/cart/add', { item: 3 }),
      ...[
        { query: `query A { a } ${BUY}` },
        { query: `query A { a } #x\r${BUY}` },
        { query: `\ufeff${BUY}` },
        { id: '9f86d0818', variables: { item: 5 } },
        { doc_id: '12345678' },
        { documentId: 'BuyNow' },
        { queryId: 'abc' },
        { mutation: 'Buy' },
        { operations: [{ query: BUY }] },
        [[{ query: BUY }]],
        { query: '{ a }', operationName: 'DeleteAll' },
        { query: 'query X { deleteUser(id: 5) { id } }' },
        { query: 'query DeleteAll { a }' },
      ].map((body) => post('/graphql', body)),
      ...['{"query":"mutation Buy { buy(a:', 'query=%7Bitems%7Bid%7D%7D', 'doc_id=5', '{ items { id } }'].flatMap((requestBody) =>
        ['/graphql', '/api/query'].map((address) => ({ ...post(address, {}), requestBody })),
      ),
      post('/api/query', { jsonrpc: '2.0', method: 'deleteItem' }),
      post('/api/search', { steps: [{ action: 'delete' }] }),
      { ...post('/api/search', {}), requestBody: 'action=delete&action=list' },
      post('/api/search/delete', { id: 5 }),
      post('/api/orders', { item: 3 }),
      post('/api/orders?list=4', { item: 3 }),
      post('/api/messages', { text: 'hello' }),
      post('/api', { action: 'list' }),
      post('/api/mailing-list', { email: 'a@x.test' }),
      post('/api/search', { type: 'delete', id: 5 }),
      ...changes.map((address) => ({ ...post(address, {}), method: 'GET', requestBody: undefined })),
      post('/api/search', { query: 'lamp' }),
      post('/graphql', { query: ITEMS_QUERY }),
    ];
    const headlessAdapter = {
      fetchHtml: async (url: string) => ({
        html: '<html><body><main>Lamp shop</main></body></html>',
        finalUrl: url,
        statusCode: 200,
        capturedApis: captured(),
      }),
    };
    const expected = [
      ['/api/search', { query: 'lamp' }],
      ['/graphql', { query: ITEMS_QUERY }],
    ];
    const sentChanges = () => web.requests.filter(({ path: address }) => changes.includes(address));
    const sent = () =>
      web.requests.filter(({ method }) => method === 'POST').map(({ path: address, body }) => [address, JSON.parse(body)]);

    it('in endpoint rediscovery', async () => {
      const tool = { name: 'list', method: 'POST', urlTemplate: `${web.url}/old`, params: [], fields: [] } as unknown as ToolSpec;
      await runTier25EndpointRediscovery({ siteUrl: `${web.url}/`, tool, allowLocalhost: true, headlessAdapter });
      expect(sent()).toEqual(expected);
      await runTier25EndpointRediscovery({
        siteUrl: `${web.url}/`,
        tool: { ...tool, method: 'GET' },
        allowLocalhost: true,
        headlessAdapter,
      });
      expect(sentChanges()).toEqual([]);
    });

    it('in first discovery', async () => {
      await discoverSite({ url: `${web.url}/`, allowLocalhost: true, useHeadless: true, headlessAdapter } as never);
      expect(new Set(sent().map((request) => JSON.stringify(request)))).toEqual(
        new Set(expected.map((request) => JSON.stringify(request))),
      );
      expect(sentChanges()).toEqual([]);
    });
  });

  it('shows the Visual Field Picker no login of another origin', async () => {
    await vault.saveSession('site_shop', login);
    const shoot = (url: string, useHeadless: boolean) =>
      capturePickerSnapshot({ url, siteOrigin: web.url, siteId: 'site_shop', sessionVault: vault, allowLocalhost: true, useHeadless });
    for (const isHeadless of [false, true]) {
      partner.requests.length = 0;
      web.requests.length = 0;
      await shoot(`${partner.url}/?${crypto.randomUUID()}`, isHeadless);
      await shoot(`${web.url}/?${crypto.randomUUID()}`, isHeadless);
      expect(partner.requests.length).toBeGreaterThan(0);
      expect(partner.requests.every(({ cookie }) => cookie === '')).toBe(true);
      expect(web.requests[0].cookie).toBe('sid=MARKER-COOKIE');
    }
  });
});
