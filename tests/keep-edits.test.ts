import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { healToolOnHtml, healToolOnJson } from '../src/server/healing/healingEngine.js';
import { applyRepair } from '../src/server/healing/saveRepair.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import type { ActionStep, FieldRecipe, HealEvent, HealPolicy, SiteBlueprint, ToolSpec } from '../src/shared/types.js';

const SHOP = 'https://shop.test';

const field = (name: string, selector: string, extra: Partial<FieldRecipe> = {}): FieldRecipe => ({
  name,
  description: name,
  strategy: 'css',
  selector,
  fallbackSelectors: [],
  valueType: 'text',
  required: false,
  fingerprint: {
    valueType: 'text',
    lengthMin: 1,
    lengthMax: 200,
    lengthAvg: 10,
    semanticTokens: [],
    preferredTags: [],
    attributeHints: [],
    structuralDepth: 1,
    sampleValues: [],
  },
  ...extra,
});

const LIST: ToolSpec = {
  id: 'tool_list',
  name: 'list',
  description: 'Lists things',
  kind: 'collection',
  method: 'GET',
  urlTemplate: SHOP,
  containerSelector: '.old-card',
  containerFallbackSelectors: ['.card'],
  params: [],
  fields: [
    field('title', '.old-title', { fallbackSelectors: ['.title'], required: true }),
    field('price', '.old-price', { fallbackSelectors: ['.price'] }),
  ],
};

const API: ToolSpec = {
  ...LIST,
  sourceMode: 'json_api',
  itemsJsonPath: 'items',
  containerSelector: undefined,
  containerFallbackSelectors: undefined,
  fields: [
    field('title', 'oldTitle', { strategy: 'json_api', jsonPath: 'oldTitle', fallbackSelectors: ['title'], required: true }),
    field('price', 'oldPrice', { strategy: 'json_api', jsonPath: 'oldPrice', fallbackSelectors: ['price'] }),
  ],
};

const WORKING: ToolSpec = {
  ...LIST,
  containerSelector: '.card',
  fields: [field('title', '.title'), field('price', '.price')],
};

const ROWS = [['Lamp', 'from 10'], ['Desk', 'from 20'], ['Chair', 'from 30']];
const PAGE = `${ROWS.map(
  ([title, price]) => `<div class="card"><h3 class="title">${title}</h3><b class="price">${price}</b></div>`,
).join('')}<a class="next" rel="next" href="?page=2">Next</a>`;
const PAYLOAD = { items: ROWS.map(([title, price]) => ({ title, price })) };

const site = (tool: ToolSpec, healPolicy?: HealPolicy): SiteBlueprint => ({
  id: 'site_shop',
  slug: 'shop',
  name: 'Shop',
  url: SHOP,
  origin: SHOP,
  description: 'Shop',
  status: 'healthy',
  version: 1,
  healPolicy,
  tools: [tool],
  createdAt: '2027-01-01T00:00:00.000Z',
  updatedAt: '2027-01-01T00:00:00.000Z',
});

const withField = (tool: ToolSpec, name: string, change: Partial<FieldRecipe>): ToolSpec => ({
  ...tool,
  fields: tool.fields.map((known) => (known.name === name ? { ...known, ...change } : known)),
});

describe('A repair keeps the edits made meanwhile', () => {
  let dataDir: string;
  let store: BlueprintStore;

  beforeEach(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-keep-edits-'));
    store = createBlueprintStore(dataDir);
  });

  afterEach(() => fsp.rm(dataDir, { recursive: true, force: true }));

  const edit = (change: (tool: ToolSpec) => ToolSpec) =>
    store.mutateSite('shop', (latest) => ({ ...latest, tools: latest.tools.map(change) }), {});
  const stored = async () => (await store.getSite('shop'))!;

  async function repair(tool: ToolSpec, change: (tool: ToolSpec) => ToolSpec, healPolicy?: HealPolicy) {
    const blueprint = await store.saveSite(site(tool, healPolicy));
    const started = { blueprint, tool: blueprint.tools[0], url: SHOP, triggerReason: 'moved', store };
    if (healPolicy !== 'propose') await edit(change);
    const result = await (tool.sourceMode === 'json_api'
      ? healToolOnJson({ ...started, jsonPayload: PAYLOAD })
      : healToolOnHtml({ ...started, html: PAGE }));
    if (healPolicy === 'propose') await edit(change);
    return result;
  }

  const addStock = (tool: ToolSpec): ToolSpec => ({
    ...tool,
    description: 'Mine',
    cacheTtlSeconds: 60,
    fields: [...tool.fields.map((known) => ({ ...known, required: true })), field('stock', '.stock')],
  });

  it.each([
    { of: 'a page', tool: LIST, title: '.title', price: '.price' },
    { of: 'an API', tool: API, title: 'title', price: 'price' },
  ])('when it saves the repair of $of', async ({ tool, title, price }) => {
    const { healed, healEvent, updatedBlueprint } = await repair(tool, addStock);
    expect(healed).toBe(true);
    expect(healEvent).toMatchObject({ fromVersion: 2, toVersion: 3 });
    const saved = await stored();
    expect(saved).toEqual(updatedBlueprint);
    expect(saved.tools).toMatchObject([
      {
        description: 'Mine',
        cacheTtlSeconds: 60,
        lastVerifiedAt: healEvent.timestamp,
        fields: [
          { name: 'title', selector: title, required: true },
          { name: 'price', selector: price, required: true },
          { name: 'stock', selector: '.stock' },
        ],
      },
    ]);
  });

  it.each([
    { edited: 'changed', change: (tool: ToolSpec) => withField(tool, 'price', { selector: '.mine' }), price: ['.mine'] },
    {
      edited: 'removed',
      change: (tool: ToolSpec) => ({ ...tool, fields: tool.fields.filter(({ name }) => name !== 'price') }),
      price: [],
    },
  ])('and repairs the rest when a field was $edited', async ({ change, price }) => {
    const { healEvent } = await repair(LIST, change);
    const [tool] = (await stored()).tools;
    expect(tool.containerSelector).toBe('.card');
    expect(tool.fields.map(({ selector }) => selector)).toEqual(['.title', ...price]);
    expect(healEvent.diffs.map(({ after }) => after)).toEqual(['.card', '.title']);
    expect(healEvent.canaryNotes).toContain('Left as changed or removed meanwhile: price');
    expect(await store.getHealEvent(healEvent.id)).toEqual(healEvent);
  });

  it.each([
    { tool: LIST, mine: { containerSelector: '.mine' } },
    { tool: API, mine: { itemsJsonPath: 'mine' } },
  ])('and saves nothing when the place of the rows was changed ($mine)', async ({ tool, mine }) => {
    const moved = tool === API ? { ...API, itemsJsonPath: 'oldItems' } : tool;
    const { healed, healEvent } = await repair(moved, (latest) => ({ ...latest, ...mine }));
    expect(healed).toBe(false);
    expect(healEvent.triggerReason).toBe('The tool was changed while it was being repaired, so the repair was not saved');
    expect(await stored()).toMatchObject({ version: 2, status: 'healthy', tools: [mine] });
    expect(await store.listHealEvents()).toEqual([]);
  });

  it.each([
    { base: WORKING, mine: { containerSelector: '.card-wrapper' } },
    { base: WORKING, mine: { urlTemplate: `${SHOP}/books` } },
    { base: API, mine: { itemsJsonPath: 'mine' } },
  ])('and applies nothing when only a field was repaired and the place of the rows was changed ($mine)', ({ base, mine }) => {
    const repaired =
      base.sourceMode === 'json_api'
        ? withField(base, 'price', { selector: 'newPrice', jsonPath: 'newPrice' })
        : withField(base, 'price', { selector: '.sale' });
    expect(applyRepair(base, repaired, base, [])).toBeDefined();
    expect(applyRepair(base, repaired, { ...base, ...mine }, [])).toBeUndefined();
  });

  describe('when a proposal is approved', () => {
    async function makeOld() {
      const file = path.join(dataDir, 'heal-events.json');
      const events = JSON.parse(await fsp.readFile(file, 'utf8')) as HealEvent[];
      await fsp.writeFile(file, JSON.stringify(events.map((event) => ({ ...event, baseTool: undefined }))));
    }

    it.each(['a new', 'an old'])('from %s version of unlatch', async (age) => {
      const { healEvent } = await repair(LIST, addStock, 'propose');
      if (age === 'an old') await makeOld();
      const approved = await store.approvePendingHeal('shop', healEvent.id);
      expect(approved.healEvent).toMatchObject({ status: 'healed', fromVersion: 1, toVersion: 3, diffs: healEvent.diffs });
      expect(approved.healEvent).not.toHaveProperty('baseTool');
      expect(approved.site.tools).toMatchObject([
        {
          description: 'Mine',
          containerSelector: '.card',
          fields: [{ selector: '.title' }, { selector: '.price' }, { selector: '.stock' }],
        },
      ]);
      const back = await store.rollbackSite('shop', 2);
      expect(back!.blueprint).toMatchObject({ version: 4, tools: [{ description: 'Mine', containerSelector: '.old-card' }] });
    });

    it('and says which part was left out', async () => {
      const { healEvent } = await repair(LIST, (tool) => withField(tool, 'price', { selector: '.mine' }), 'propose');
      const approved = await store.approvePendingHeal('shop', healEvent.id);
      expect(approved.site.tools[0].fields.map(({ selector }) => selector)).toEqual(['.title', '.mine']);
      expect(approved.healEvent.diffs.map(({ after }) => after)).toEqual(['.card', '.title']);
      expect(approved.healEvent.canaryNotes).toContain('Left as changed or removed meanwhile: price');
    });

    it('and refuses a proposal that no longer fits', async () => {
      const { healEvent } = await repair(LIST, (tool) => ({ ...tool, containerSelector: '.mine' }), 'propose');
      const before = await stored();
      await expect(store.approvePendingHeal('shop', healEvent.id)).rejects.toMatchObject({
        statusCode: 409,
        message:
          '"list" was changed after this repair was proposed, so the repair was not applied and the tool stays as it is. Reject it, and the next run that needs a repair proposes a new one',
      });
      expect(await stored()).toEqual(before);
      expect(await store.getHealEvent(healEvent.id)).toMatchObject({ status: 'pending' });
      expect(await store.rejectPendingHeal('shop', healEvent.id)).not.toHaveProperty('baseTool');
    });

    it('and refuses an old proposal whose version is not on record', async () => {
      const { healEvent } = await repair(LIST, addStock, 'propose');
      await makeOld();
      await fsp.rm(path.join(dataDir, 'revisions'), { recursive: true });
      await expect(store.approvePendingHeal('shop', healEvent.id)).rejects.toMatchObject({
        statusCode: 409,
        message:
          'This repair of "list" cannot be applied, because the version it was made for is no longer on record. Reject it, and the next run that needs a repair proposes a new one',
      });
      expect(await stored()).toMatchObject({ version: 2 });
    });
  });

  it('when the address of an API moved', () => {
    const base = { ...API, urlTemplate: `${SHOP}/v1` };
    const repaired = { ...withField(base, 'title', { selector: 'name', jsonPath: 'name' }), urlTemplate: `${SHOP}/v2` };
    expect(applyRepair(base, repaired, { ...base, description: 'Mine' }, [])!.tool).toMatchObject({
      description: 'Mine',
      urlTemplate: `${SHOP}/v2`,
      fields: [{ jsonPath: 'name' }, { jsonPath: 'oldPrice' }],
    });
    expect(applyRepair(base, repaired, { ...base, urlTemplate: `${SHOP}/mine` }, [])).toBeUndefined();
  });

  it.each([
    { mine: undefined, saved: '.next', params: ['mine', 'maxPages'] },
    { mine: '.mine', saved: '.mine', params: ['mine', 'maxPages'] },
  ])('when the link to the next page is found (mine: $mine)', ({ mine, saved, params }) => {
    const param = (name: string) => ({ name, type: 'number' as const, description: name, required: false });
    const repaired = { ...LIST, containerSelector: '.card', paginationSelector: '.next', params: [param('maxPages')] };
    const { tool } = applyRepair(LIST, repaired, { ...LIST, paginationSelector: mine, params: [param('mine')] }, [])!;
    expect(tool.paginationSelector).toBe(saved);
    expect(tool.params.map(({ name }) => name)).toEqual(params);
  });

  describe('when a step of an action moved', () => {
    const click = (selector: string, extra: Partial<ActionStep> = {}): ActionStep => ({ type: 'click', selector, ...extra });
    const base: ToolSpec = { ...LIST, kind: 'action', actionSteps: [click('#open'), click('#send')] };
    const repaired = { ...base, actionSteps: [click('#open'), click('#order', { fallbackSelectors: ['#send'] })] };
    const order = { selector: '#order', fallbackSelectors: ['#send'] };
    const diffs = [{ toolName: 'list', fieldName: 'step[1]', target: 'field' as const, before: '#send', after: '#order' }];

    it.each([
      { edit: 'its wait', steps: [click('#open'), click('#send', { timeoutMs: 9 })], saved: [{}, { ...order, timeoutMs: 9 }] },
      { edit: 'a step before it', steps: [click('#mine'), ...base.actionSteps!], saved: [{ selector: '#mine' }, {}, order] },
      { edit: 'its fallbacks', steps: [click('#open'), click('#send', { fallbackSelectors: ['.mine'] })], saved: [{}, { selector: '#order', fallbackSelectors: ['.mine'] }] },
    ])('and $edit was changed', ({ steps, saved }) => {
      const applied = applyRepair(base, repaired, { ...base, actionSteps: steps }, diffs)!;
      expect(applied.tool.actionSteps).toMatchObject(saved);
      expect(applied.diffs).toEqual(diffs);
    });

    it('and that step was changed or removed', () => {
      for (const steps of [[click('#open'), click('#mine')], [click('#open')]]) {
        expect(applyRepair(base, repaired, { ...base, actionSteps: steps }, diffs)).toBeUndefined();
      }
    });
  });
});
