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
    expect(result.missedPage).toBe(true);
    expect(result.trust!.certainty).toBe('medium');
    expect(result.trust!.reasons).toContain('A later page could not be read, so the list may be incomplete.');
  });

  it('does not count a bot check served for a later page', async () => {
    const challenge = '<title>Just a moment...</title><div id="cf-challenge-running"></div><script src="/cdn-cgi/challenge-platform/x.js"></script>';
    const result = await run(
      list({ paginationSelector: 'a.next' }),
      (url) => (url.includes('page=2') ? page(challenge) : page(`${ITEMS}<a class="next" href="/lamps?page=2">Next</a>`)),
      { maxPages: 3 },
    );
    expect(result).toMatchObject({ ok: true, itemCount: 2, pagesFetched: 1, missedPage: true });
    expect(result.trust!.reasons).toEqual(['A later page could not be read, so the list may be incomplete.']);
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

  it('names an unchecked earlier warning', async () => {
    const result = await run(list({ needsLook: 'This may be wrong: x' }));
    expect(result.trust).toMatchObject({
      certainty: 'medium',
      reasons: ['An earlier run of this tool looked wrong, and nobody has checked it since.'],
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
