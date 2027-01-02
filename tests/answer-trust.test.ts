import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, describe, expect, it } from 'vitest';
import { describeTrust, TRUST_NOTE } from '../src/server/healing/answerTrust.js';
import { createToolResponseCache } from '../src/server/healing/responseCache.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { generateCodeModeSdkTypes } from '../src/server/mcp/codeModeSandbox.js';
import { createSiteMcpServer } from '../src/server/mcp/mcpServerFactory.js';
import { generateOpenApiSpec } from '../src/server/openapi/generator.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import type { ExecutionResult, FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://shop.example/lamps';
const NOW = '2026-12-31T12:00:00.000Z';

const siteWith = (tools: ToolSpec[]): SiteBlueprint => ({
  id: 'site_1',
  slug: 'shop',
  name: 'Shop',
  url: PAGE,
  origin: 'https://shop.example',
  description: '',
  status: 'healthy',
  version: 1,
  tools,
  createdAt: NOW,
  updatedAt: NOW,
});

const field = (name: string, rest: Partial<FieldRecipe>): FieldRecipe => ({
  name,
  description: '',
  strategy: 'css',
  selector: name,
  fallbackSelectors: [],
  valueType: 'text',
  required: false,
  fingerprint: {
    valueType: 'text',
    lengthMin: 0,
    lengthMax: 0,
    lengthAvg: 0,
    semanticTokens: [],
    preferredTags: [],
    attributeHints: [],
    structuralDepth: 1,
    sampleValues: [],
  },
  ...rest,
});

const list = (rest: Partial<ToolSpec> = {}): ToolSpec => ({
  id: 'tool_1',
  name: 'read',
  description: '',
  kind: 'collection',
  method: 'GET',
  urlTemplate: PAGE,
  containerSelector: '.item',
  params: [],
  fields: [field('h3', { required: true })],
  minItems: 1,
  ...rest,
});

const ITEMS = '<div class="item"><h3>Lamp 1</h3></div><div class="item"><h3>Lamp 2</h3></div>';

const optionsFor = (answer: (url: string) => Response) => ({
  maxRetries: 0,
  lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  fetchImpl: async (input: unknown) => answer(String(input)),
});

const page = (body: string, status = 200) =>
  new Response(`<main>${body}</main>`, { status, headers: { 'content-type': 'text/html' } });

const run = (tool: ToolSpec, answer = (_url: string) => page(ITEMS), params: Record<string, unknown> = {}) =>
  executeTool({
    blueprint: siteWith([tool]),
    toolName: 'read',
    params,
    fetchOptions: optionsFor(answer),
    responseCache: createToolResponseCache(),
  });

const directories: string[] = [];

afterAll(async () => {
  await Promise.all(directories.map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe('Every answer says how fresh and how certain it is', () => {
  it('says a live read is live and certain', async () => {
    const result = await run(list());
    expect(result.trust).toEqual({
      readAt: result.executedAt,
      fromCache: false,
      certainty: 'high',
      reasons: ['The checks passed.'],
    });
  });

  it('keeps the first read time for a cached answer', async () => {
    const blueprint = siteWith([list({ cacheTtlSeconds: 60 })]);
    const responseCache = createToolResponseCache();
    const call = () =>
      executeTool({ blueprint, toolName: 'read', fetchOptions: optionsFor(() => page(ITEMS)), responseCache });
    const first = await call();
    await new Promise((done) => setTimeout(done, 5));
    const second = await call();
    expect(second.trust).toMatchObject({ fromCache: true, readAt: first.executedAt });
  });

  it('names a failed run', async () => {
    const result = await run(list(), () => page('', 500));
    expect(result.ok).toBe(false);
    expect(result.trust).toMatchObject({
      certainty: 'low',
      reasons: ['The run did not succeed, so the data may be missing or incomplete.'],
    });
  });

  it('names a page that could not be read', async () => {
    const result = await run(
      list({ paginationSelector: 'a.next' }),
      (url) => (url.includes('page=2') ? page('', 404) : page(`${ITEMS}<a class="next" href="/lamps?page=2">Next</a>`)),
      { maxPages: 2 },
    );
    expect(result).toMatchObject({ hasMorePages: true, stoppedEarly: 'failed' });
    expect(result.trust!.certainty).toBe('medium');
    expect(result.trust!.reasons).toContain('A later page could not be found or read, so the list may be incomplete.');
  });

  it('doubts that nothing matches while the site has more pages', async () => {
    const tool = list({
      kind: 'search',
      paginationSelector: 'a.next',
      params: [{ name: 'query', type: 'string', description: '', required: false, in: 'filter' }],
    });
    const pages = (url: string) =>
      url.includes('page=2')
        ? page('<div class="item"><h3>Willow Chair</h3></div>')
        : page(`${ITEMS}<a class="next" href="/lamps?page=2">Next</a>`);
    const first = await run(tool, pages, { query: 'willow' });
    expect(first).toMatchObject({ ok: true, itemCount: 0, hasMorePages: true });
    expect(first.trust).toMatchObject({
      certainty: 'medium',
      reasons: ['Nothing matched on the pages read, but the site has more pages. Ask for more with maxPages.'],
    });
    expect(await run(tool, pages, { query: 'willow', maxPages: 2 })).toMatchObject({ itemCount: 1, trust: { certainty: 'high' } });
  });

  it('doubts that nothing matches while a data address may have more pages', async () => {
    const query = { name: 'query', type: 'string', description: '', required: false, in: 'filter' } as const;
    const tool = (rest: Partial<ToolSpec>) =>
      list({ kind: 'search', sourceMode: 'json_api', itemsJsonPath: 'rows', params: [query], fields: [field('h3', { required: true, jsonPath: 'h3' })], ...rest });
    const answer = () => new Response('{"rows":[{"h3":"Lamp"},{"h3":"Desk"}]}', { headers: { 'content-type': 'application/json' } });
    const paged = tool({ jsonPagination: { mode: 'page', paramName: 'page' } });
    expect(await run(paged, answer, { query: 'willow' })).toMatchObject({
      ok: true,
      itemCount: 0,
      trust: { certainty: 'medium', reasons: ['Nothing matched on the pages read, but the site may have more pages. Ask for more with maxPages.'] },
    });
    expect(await run(tool({}), answer, { query: 'willow' })).toMatchObject({ ok: true, itemCount: 0, trust: { certainty: 'high' } });
  });

  it('does not send anyone for more pages than one run reads', async () => {
    const tool = list({
      kind: 'search',
      paginationSelector: 'a.next',
      params: [{ name: 'query', type: 'string', description: '', required: false, in: 'filter' }],
    });
    const pages = (url: string) => {
      const at = Number(/page=(\d+)/.exec(url)?.[1] ?? 1);
      return page(`<div class="item"><h3>Lamp ${at}</h3></div><a class="next" href="/lamps?page=${at + 1}">Next</a>`);
    };
    const { trust } = await run(tool, pages, { query: 'willow', maxPages: 5 });
    expect(trust!.reasons).toEqual(['Nothing matched on the pages read, but the site has more pages.']);
  });

  it('does not count a bot check served for a later page', async () => {
    const challenge = '<title>Just a moment...</title><div id="cf-challenge-running"></div><script src="/cdn-cgi/challenge-platform/x.js"></script>';
    const result = await run(
      list({ paginationSelector: 'a.next' }),
      (url) => (url.includes('page=2') ? page(challenge) : page(`${ITEMS}<a class="next" href="/lamps?page=2">Next</a>`)),
      { maxPages: 3 },
    );
    expect(result).toMatchObject({ ok: true, itemCount: 2, pagesFetched: 1, stoppedEarly: 'failed' });
    expect(result.trust!.reasons).toEqual(['A later page could not be found or read, so the list may be incomplete.']);
  });

  it('says that a filtered search read only the first page of the list', async () => {
    const asked: string[] = [];
    const search = list({
      kind: 'search',
      urlTemplate: 'https://shop.example/search?query={query}',
      paginationSelector: 'a.next',
      params: [{ name: 'query', type: 'string', description: '', required: false, in: 'query' }],
    });
    const result = await run(
      search,
      (url) => {
        asked.push(url);
        return url.includes('/search')
          ? page('')
          : page('<div class="item"><h3>Red Desk Lamp</h3></div><a class="next" href="/lamps?page=2">Next</a>');
      },
      { query: 'red', maxPages: 5 },
    );
    expect(asked).toEqual(['https://shop.example/search?query=red', PAGE]);
    expect(result.trust).toMatchObject({
      certainty: 'medium',
      reasons: ["The site's search gave nothing usable, so only the first page of the list was read and filtered."],
    });
  });

  const searchFor = (listBody: string) =>
    run(
      list({
        kind: 'search',
        urlTemplate: 'https://shop.example/search?query={query}',
        params: [{ name: 'query', type: 'string', description: '', required: false, in: 'query' }],
      }),
      (url) => page(url.includes('/search') ? `<h1>Search</h1><p>${'Open every day. '.repeat(20)}</p>` : listBody),
      { query: 'lamp' },
    );

  it('doubts an empty search when the full list gives no item either', async () => {
    const result = await searchFor('<div class="g-tile"><h3>Oak Lamp</h3></div>');
    expect(result).toMatchObject({ ok: true, data: [], itemCount: 0 });
    expect(result.trust).toMatchObject({
      certainty: 'medium',
      reasons: ['The search found nothing, but no item could be read from the full list either, so this may not mean that nothing matches.'],
    });
  });

  it('is not certain of an empty search when only the list can be read', async () => {
    const result = await searchFor('<div class="item"><h3>Red Chair</h3></div>');
    expect(result).toMatchObject({ ok: true, data: [], itemCount: 0 });
    expect(result.trust).toMatchObject({
      certainty: 'medium',
      reasons: ['No item could be read from the answer, so this may not mean that nothing matches.'],
    });
  });

  const filler = `<h1>Shop</h1><p>${'Open every day. '.repeat(20)}</p>`;
  const filterSearch = list({
    kind: 'search',
    params: [{ name: 'query', type: 'string', description: '', required: false, in: 'filter' }],
  });
  const unread = 'No item could be read from the answer, so this may not mean that nothing matches.';

  it('is certain of an empty filtered search when the page gave items and none match', async () => {
    const result = await run(filterSearch, () => page(`${filler}<div class="item"><h3>Red Chair</h3></div>`), { query: 'lamp' });
    expect(result).toMatchObject({ ok: true, data: [], itemCount: 0 });
    expect(result.trust).toMatchObject({ certainty: 'high', reasons: ['The checks passed.'] });
  });

  it.each(['query', 'category'])('fails when no item can be read for a %s that is filtered here', async (name) => {
    const result = await run(
      { ...filterSearch, params: [{ name, type: 'string', description: '', required: false, in: 'filter' }] },
      () => page(`${filler}<div class="g-tile"><h3>Oak Lamp</h3></div>`),
      { [name]: 'lamp' },
    );
    expect(result).toMatchObject({ ok: false, trust: { certainty: 'low' } });
  });

  const jsonSearch = (where: 'filter' | 'query', body: string) =>
    run(
      list({
        sourceMode: 'json_api',
        itemsJsonPath: '$.items',
        params: [{ name: 'query', type: 'string', description: '', required: false, in: where }],
      }),
      () => new Response(body, { headers: { 'content-type': 'application/json' } }),
      { query: 'lamp' },
    );

  it.each(['filter', 'query'] as const)('repairs moved items for a word of the %s', async (where) => {
    const result = await jsonSearch(where, '{"records":[{"h3":"Oak Lamp"}]}');
    expect(result).toMatchObject({ ok: true, healed: true, data: [{ h3: 'Oak Lamp' }], trust: { certainty: 'medium' } });
  });

  it('fails on renamed fields of a list that is filtered here', async () => {
    const result = await jsonSearch('filter', '{"items":[{"label":"Oak Lamp"}]}');
    expect(result).toMatchObject({ ok: false, trust: { certainty: 'low' } });
  });

  it.each<[string, 'filter' | 'query', string, string]>([
    ['an empty list', 'query', '{"items":[]}', 'high'],
    ['items read but none match', 'filter', '{"items":[{"h3":"Red Chair"}]}', 'high'],
  ])('judges an empty filtered JSON answer: %s', async (_, where, body, certainty) => {
    const result = await jsonSearch(where, body);
    expect(result).toMatchObject({ ok: true, data: [], itemCount: 0 });
    expect(result.trust).toMatchObject({ certainty, reasons: [certainty === 'high' ? 'The checks passed.' : unread] });
  });

  it('doubts an empty search when the full list cannot be fetched', async () => {
    const result = await run(
      list({
        kind: 'search',
        urlTemplate: 'https://shop.example/search?query={query}',
        params: [{ name: 'query', type: 'string', description: '', required: false, in: 'query' }],
      }),
      (url) => (url.includes('/search') ? page(filler) : page('', 500)),
      { query: 'lamp' },
    );
    expect(result).toMatchObject({ ok: true, data: [], itemCount: 0 });
    expect(result.trust).toMatchObject({
      certainty: 'medium',
      reasons: ['The search found nothing, and the full list could not be read to check this.'],
    });
  });

  it('names an unchecked earlier warning', async () => {
    const result = await run(list({ needsLook: 'This may be wrong: x' }));
    expect(result.trust).toMatchObject({
      certainty: 'medium',
      reasons: ['An earlier run of this tool looked wrong, and nobody has checked it since.'],
    });
  });

  const lookUp = async (
    healPolicy: 'auto' | 'propose',
    rest: Partial<ToolSpec> = {},
    names = ['Oak Lamp', 'Pine Desk'],
  ) => {
    const moved = (name: string, backup: string, extra: Partial<FieldRecipe> = {}) =>
      field(name, { selector: `.old-${name}`, fallbackSelectors: [backup], required: true, ...extra });
    const products = list({
      name: 'list_products',
      containerSelector: '.old',
      containerFallbackSelectors: ['.card'],
      fields: [moved('title', 'h3'), moved('url', 'a', { valueType: 'url', attribute: 'href' })],
      ...rest,
    });
    const detail = list({
      id: 'tool_2',
      kind: 'detail',
      urlTemplate: 'https://shop.example/item/1',
      containerSelector: undefined,
      fields: [field('h1', { required: true })],
      sourceCollectionTool: 'list_products',
    });
    const cards = names
      .map((name, index) => `<div class="card"><h3>${name}</h3><a href="/item/${index + 1}">View</a></div>`)
      .join('');
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'web2mcp-trust-'));
    directories.push(directory);
    const store = createBlueprintStore(directory);
    const site = { ...siteWith([products, detail]), healPolicy };
    await store.saveSite(site);
    return executeTool({
      blueprint: site,
      store,
      toolName: 'read',
      params: { query: 'oak lamp' },
      fetchOptions: optionsFor((url) => page(url.includes('/item/') ? '<h1>Oak Lamp</h1>' : cards)),
      responseCache: createToolResponseCache(),
    });
  };

  const fromList = (reason: string) => `From list_products, used to find the item: ${reason}`;

  it('carries a repair of the list into an item found by query', async () => {
    const result = await lookUp('auto');
    expect(result.ok).toBe(true);
    expect(result.trust).toMatchObject({
      certainty: 'medium',
      reasons: [fromList('The page had changed and the tool repaired itself during this run.')],
    });
  });

  it('carries a repair that waits for approval into a lookup that found nothing', async () => {
    const result = await lookUp('propose', { needsLook: 'This may be wrong: x' });
    expect(result).toMatchObject({ ok: false, errorKind: 'not_found' });
    expect(result.trust!.certainty).toBe('low');
    expect(result.trust!.reasons).toEqual(
      expect.arrayContaining([
        fromList('An earlier run of this tool looked wrong, and nobody has checked it since.'),
        fromList('A repair of this tool is waiting for your approval.'),
      ]),
    );
  });

  it('points at the list for a warning the item does not carry', async () => {
    const title = field('title', { selector: 'h3', required: true });
    const result = await lookUp(
      'auto',
      {
        containerSelector: '.card',
        fields: [
          { ...title, fingerprint: { ...title.fingerprint, sampleValues: ['Oak Lamp', 'Pine Desk', 'Wool Rug', 'Clay Pot', 'Cork Mat'] } },
          field('url', { selector: 'a', valueType: 'url', attribute: 'href', required: true }),
        ],
        baselineSampleCount: 8,
      },
      Array<string>(8).fill('Oak Lamp'),
    );
    expect(result.ok).toBe(true);
    expect(result.warning).toBeUndefined();
    expect(result.trust).toMatchObject({
      certainty: 'low',
      reasons: [fromList('Some values may be wrong. Run list_products to see which.')],
    });
  });

  const good = {
    ok: true,
    itemCount: 1,
    executedAt: NOW,
    validation: { requiredCoverage: 1, typeAccuracy: 1 },
  } as ExecutionResult;

  it('ranks the reasons', () => {
    expect(describeTrust({ ...good, warning: 'w', healed: true })).toMatchObject({
      certainty: 'low',
      reasons: [
        'Some values may be wrong. The warning says which.',
        'The page had changed and the tool repaired itself during this run.',
      ],
    });
  });

  it('dates an archived copy', () => {
    expect(describeTrust(good, { archivedOn: '2025-03-01' })).toMatchObject({
      readAt: '2025-03-01',
      certainty: 'medium',
      reasons: ['This is a saved copy from the Internet Archive, not the live page.'],
    });
  });

  it('tells an agent over MCP', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'web2mcp-trust-'));
    directories.push(directory);
    const store = createBlueprintStore(directory);
    const site = siteWith([list()]);
    await store.saveSite(site);
    const fetchOptions = optionsFor(() => page(ITEMS));
    const mcp = createSiteMcpServer(site, {
      store,
      executeToolFn: (blueprint, toolName, params) =>
        executeTool({ blueprint, toolName, params, fetchOptions, store }),
    });
    const client = new Client({ name: 'test', version: '1' });
    const [mine, theirs] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(theirs), client.connect(mine)]);
    const { tools } = await client.listTools();
    expect(tools.find(({ name }) => name === 'read')!.description).toContain(TRUST_NOTE);
    const { content } = (await client.callTool({ name: 'read', arguments: {} })) as { content: { text: string }[] };
    expect((JSON.parse(content[0].text) as ExecutionResult).trust!.certainty).toBe('high');
    await client.close();
  });

  it('describes it in OpenAPI and Code Mode', () => {
    const site = siteWith([list()]);
    const spec = generateOpenApiSpec(site) as any;
    expect(spec.components.schemas.ExecutionEnvelope.properties.trust.properties.certainty.enum).toEqual([
      'high',
      'medium',
      'low',
    ]);
    expect(generateCodeModeSdkTypes(site)).toContain('trust?: { readAt: string');
  });
});
