import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appSettingsSchema,
  blueprintRevisionSchema,
  healEventSchema,
  siteBlueprintSchema,
} from '../src/shared/schemas.js';
import type {
  HealEvent,
  SiteBlueprint,
  ToolSpec,
} from '../src/shared/types.js';
import {
  type BlueprintStore,
  createBlueprintStore,
  maskApiKey,
  maskSettings,
} from '../src/server/store/blueprintStore.js';

function makeTool(overrides: Partial<ToolSpec> = {}): ToolSpec {
  return {
    id: 'tool_list_items',
    name: 'list_items',
    description: 'List catalog items',
    kind: 'collection',
    method: 'GET',
    urlTemplate: 'http://127.0.0.1:4321/lab',
    containerSelector: 'article.product-card',
    containerFallbackSelectors: ['.product-card'],
    minItems: 1,
    params: [],
    fields: [
      {
        name: 'title',
        description: 'Product title',
        strategy: 'css',
        selector: 'h3.title',
        fallbackSelectors: ['h3'],
        valueType: 'text',
        required: true,
        fingerprint: {
          valueType: 'text',
          lengthMin: 5,
          lengthMax: 40,
          lengthAvg: 18,
          semanticTokens: ['title', 'product'],
          preferredTags: ['h3', 'h2'],
          attributeHints: [],
          structuralDepth: 2,
          sampleValues: ['Widget Alpha'],
        },
      },
    ],
    ...overrides,
  };
}

function makeBlueprint(overrides: Partial<SiteBlueprint> = {}): SiteBlueprint {
  const now = new Date().toISOString();
  return {
    id: 'site_demo_1',
    slug: 'demo-shop',
    name: 'Demo Shop',
    url: 'http://127.0.0.1:4321/lab',
    origin: 'http://127.0.0.1:4321',
    description: 'Demo catalog site',
    status: 'healthy',
    version: 1,
    allowLocalhost: true,
    tools: [makeTool()],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeHealEvent(overrides: Partial<HealEvent> = {}): HealEvent {
  return {
    id: `heal_${Math.random().toString(36).slice(2, 10)}`,
    siteId: 'site_demo_1',
    toolName: 'list_items',
    timestamp: new Date().toISOString(),
    status: 'healed',
    winningTier: 2,
    confidence: 0.91,
    fromVersion: 1,
    toVersion: 2,
    triggerReason: 'Container selector matched 0 items',
    diffs: [
      {
        toolName: 'list_items',
        target: 'container',
        before: 'article.product-card',
        after: 'div.catalog-tile',
      },
    ],
    attempts: [
      {
        tier: 1,
        strategyName: 'fallback_selectors',
        succeeded: false,
        confidence: 0,
        durationMs: 4,
        reason: 'Fallback selectors yielded 0 items',
      },
      {
        tier: 2,
        strategyName: 'semantic_synthesizer',
        succeeded: true,
        confidence: 0.91,
        durationMs: 12,
        reason: 'Matched repeating card container via semantic fingerprint',
      },
    ],
    durationMs: 16,
    ...overrides,
  };
}

describe('BlueprintStore', () => {
  let tmpDir: string;
  let store: BlueprintStore;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-store-test-'));
    store = createBlueprintStore(tmpDir);
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe('atomic persistence & concurrency', () => {
    it('persists JSON files cleanly with no leftover temp files and survives re-instantiation', async () => {
      const bp = makeBlueprint();
      await store.saveSite(bp);
      await store.appendHealEvent(makeHealEvent({ id: 'heal_persist_1' }));
      await store.updateSettings({ watchdogEnabled: true, watchdogIntervalSeconds: 30 });

      const rootEntries = await fsp.readdir(tmpDir);
      expect(rootEntries).toContain('sites.json');
      expect(rootEntries).toContain('heal-events.json');
      expect(rootEntries).toContain('settings.json');
      expect(rootEntries).toContain('revisions');
      expect(rootEntries.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);

      const revEntries = await fsp.readdir(path.join(tmpDir, 'revisions'));
      expect(revEntries.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);

      // Re-open store against same directory
      const freshStore = createBlueprintStore(tmpDir);
      const loaded = await freshStore.getSite(bp.id);
      expect(loaded).toBeDefined();
      expect(loaded?.name).toBe('Demo Shop');
      expect((await freshStore.getHealEvent('heal_persist_1'))?.id).toBe('heal_persist_1');
      expect((await freshStore.getSettings()).watchdogEnabled).toBe(true);
    });

    it('serializes concurrent writes without losing records or corrupting JSON', async () => {
      const sites = Array.from({ length: 12 }, (_, i) =>
        makeBlueprint({
          id: `site_concurrent_${i}`,
          slug: `concurrent-${i}`,
          name: `Concurrent Site ${i}`,
        }),
      );

      await Promise.all(sites.map((s) => store.saveSite(s)));
      const allSites = await store.listSites();
      expect(allSites).toHaveLength(12);

      const events = Array.from({ length: 15 }, (_, i) =>
        makeHealEvent({
          id: `heal_concurrent_${i}`,
          timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        }),
      );
      await Promise.all(events.map((e) => store.appendHealEvent(e)));
      const allEvents = await store.listHealEvents();
      expect(allEvents).toHaveLength(15);
    });

    it('returns deep clones so external mutations do not corrupt stored records', async () => {
      const saved = await store.saveSite(makeBlueprint());
      saved.name = 'Mutated Name';
      saved.tools[0].name = 'mutated_tool';

      const reloaded = await store.getSite(saved.id);
      expect(reloaded?.name).toBe('Demo Shop');
      expect(reloaded?.tools[0].name).toBe('list_items');
    });
  });

  describe('site CRUD & status updates', () => {
    it('supports save, get by id or slug, list, update, status patch, and delete', async () => {
      expect(await store.listSites()).toEqual([]);

      const bp1 = makeBlueprint({ id: 'site_a', slug: 'alpha', name: 'Alpha' });
      const bp2 = makeBlueprint({ id: 'site_b', slug: 'beta', name: 'Beta' });

      const saved1 = await store.saveSite(bp1);
      // Ensure distinct updatedAt for deterministic sort order
      await new Promise((r) => setTimeout(r, 15));
      const saved2 = await store.saveSite(bp2);

      expect(siteBlueprintSchema.safeParse(saved1).success).toBe(true);
      expect(siteBlueprintSchema.safeParse(saved2).success).toBe(true);

      // Lookup by id and slug
      expect((await store.getSite('site_a'))?.slug).toBe('alpha');
      expect((await store.getSite('beta'))?.id).toBe('site_b');
      expect(await store.getSite('nonexistent')).toBeUndefined();

      // List returns newest updatedAt first
      const list = await store.listSites();
      expect(list.map((s) => s.id)).toEqual(['site_b', 'site_a']);

      // Update status & clear lastError
      const degraded = await store.updateSiteStatus('alpha', {
        status: 'degraded',
        lastError: 'HTTP 503',
        lastCheckedAt: '2026-01-01T10:00:00.000Z',
      });
      expect(degraded?.status).toBe('degraded');
      expect(degraded?.lastError).toBe('HTTP 503');

      const recovered = await store.updateSiteStatus('site_a', {
        status: 'healthy',
        lastError: undefined,
      });
      expect(recovered?.status).toBe('healthy');
      expect(recovered?.lastError).toBeUndefined();
      expect(await store.updateSiteStatus('missing', { status: 'broken' })).toBeUndefined();

      // Delete removes site and its revision file
      const revFile = path.join(tmpDir, 'revisions', 'site_a.json');
      expect(fs.existsSync(revFile)).toBe(true);
      expect(await store.deleteSite('alpha')).toBe(true);
      expect(await store.deleteSite('alpha')).toBe(false);
      expect(await store.getSite('site_a')).toBeUndefined();
      expect(fs.existsSync(revFile)).toBe(false);
    });

    it('respects createRevision: false when saving a site', async () => {
      const bp = makeBlueprint({ id: 'site_no_rev', slug: 'no-rev' });
      await store.saveSite(bp, { createRevision: false });
      expect(await store.listRevisions(bp.id)).toEqual([]);
    });
  });

  describe('immutable revisions & rollback', () => {
    it('creates immutable versioned revisions and rolls back by creating a new forward version', async () => {
      const v1 = makeBlueprint({
        id: 'site_rev',
        slug: 'rev-shop',
        version: 1,
        tools: [makeTool({ containerSelector: 'article.v1-card' })],
      });
      await store.saveSite(v1, { source: 'discovery', reason: 'Initial discovery' });

      // Attempting to overwrite v1 revision must preserve the original immutable v1 snapshot
      const tamperedV1 = makeBlueprint({
        id: 'site_rev',
        slug: 'rev-shop',
        version: 1,
        tools: [makeTool({ containerSelector: 'article.tampered' })],
      });
      const existingRev1 = await store.saveRevision('site_rev', tamperedV1, {
        source: 'manual',
        reason: 'Attempt overwrite',
      });
      expect(existingRev1.blueprint.tools[0].containerSelector).toBe('article.v1-card');
      expect(existingRev1.source).toBe('discovery');

      // Save v2 from healing
      const v2 = makeBlueprint({
        id: 'site_rev',
        slug: 'rev-shop',
        version: 2,
        status: 'healed',
        tools: [makeTool({ containerSelector: 'div.v2-tile' })],
      });
      await store.saveSite(v2, {
        source: 'heal_tier2',
        reason: 'Auto-healed container drift',
        healEventId: 'heal_v1_v2',
      });

      const revisionsBefore = await store.listRevisions('site_rev');
      expect(revisionsBefore.map((r) => r.version)).toEqual([1, 2]);
      expect(revisionsBefore[1].healEventId).toBe('heal_v1_v2');
      for (const rev of revisionsBefore) {
        expect(blueprintRevisionSchema.safeParse(rev).success).toBe(true);
      }

      // Roll back to v1 -> produces v3 with v1 blueprint content
      const rolled = await store.rollbackSite('rev-shop', 1, 'Revert bad selector');
      expect(rolled).toBeDefined();
      expect(rolled?.blueprint.version).toBe(3);
      expect(rolled?.blueprint.tools[0].containerSelector).toBe('article.v1-card');
      expect(rolled?.revision.version).toBe(3);
      expect(rolled?.revision.source).toBe('rollback');
      expect(rolled?.revision.reason).toBe('Revert bad selector');

      // Current site reflects v3, and revisions 1, 2, 3 all remain intact
      const current = await store.getSite('site_rev');
      expect(current?.version).toBe(3);
      expect(current?.tools[0].containerSelector).toBe('article.v1-card');

      const revisionsAfter = await store.listRevisions('site_rev');
      expect(revisionsAfter.map((r) => r.version)).toEqual([1, 2, 3]);
      expect((await store.getRevision('site_rev', 2))?.blueprint.tools[0].containerSelector).toBe(
        'div.v2-tile',
      );

      // Unknown site or version returns undefined
      expect(await store.rollbackSite('site_rev', 99)).toBeUndefined();
      expect(await store.rollbackSite('unknown_site', 1)).toBeUndefined();
    });
  });

  describe('heal-event append & filtering', () => {
    it('appends events, orders newest-first, and supports siteId/toolName/status/limit filters', async () => {
      const e1 = makeHealEvent({
        id: 'heal_1',
        siteId: 'site_1',
        toolName: 'list_items',
        status: 'healed',
        timestamp: '2026-01-01T10:00:00.000Z',
      });
      const e2 = makeHealEvent({
        id: 'heal_2',
        siteId: 'site_1',
        toolName: 'get_item',
        status: 'failed',
        winningTier: undefined,
        toVersion: undefined,
        timestamp: '2026-01-01T11:00:00.000Z',
      });
      const e3 = makeHealEvent({
        id: 'heal_3',
        siteId: 'site_2',
        toolName: 'list_items',
        status: 'transient_error',
        winningTier: undefined,
        toVersion: undefined,
        timestamp: '2026-01-01T12:00:00.000Z',
      });

      for (const ev of [e1, e2, e3]) {
        expect(healEventSchema.safeParse(ev).success).toBe(true);
        await store.appendHealEvent(ev);
      }

      // Default ordering: newest first
      const all = await store.listHealEvents();
      expect(all.map((e) => e.id)).toEqual(['heal_3', 'heal_2', 'heal_1']);

      // Filter by siteId
      expect((await store.listHealEvents({ siteId: 'site_1' })).map((e) => e.id)).toEqual([
        'heal_2',
        'heal_1',
      ]);

      // Filter by toolName
      expect((await store.listHealEvents({ toolName: 'list_items' })).map((e) => e.id)).toEqual([
        'heal_3',
        'heal_1',
      ]);

      // Filter by status
      expect((await store.listHealEvents({ status: 'failed' })).map((e) => e.id)).toEqual([
        'heal_2',
      ]);

      // Combined filters + limit
      expect(
        (await store.listHealEvents({ siteId: 'site_1', status: 'healed', limit: 1 })).map(
          (e) => e.id,
        ),
      ).toEqual(['heal_1']);

      expect(await store.listHealEvents({ limit: 0 })).toEqual([]);
      expect((await store.getHealEvent('heal_2'))?.status).toBe('failed');
      expect(await store.getHealEvent('heal_missing')).toBeUndefined();
    });
  });

  describe('settings API-key masking & preservation', () => {
    it('masks API keys accurately and never leaks raw apiKey in public settings', async () => {
      expect(maskApiKey(undefined)).toBeUndefined();
      expect(maskApiKey('')).toBeUndefined();
      expect(maskApiKey('   ')).toBeUndefined();
      expect(maskApiKey('short')).toBe('***');
      expect(maskApiKey('123456')).toBe('***');
      expect(maskApiKey('sk-proj-secret987654')).toBe('sk-***654');

      // Initial defaults
      const initial = await store.getSettings();
      expect(appSettingsSchema.safeParse(initial).success).toBe(true);
      expect(initial.llm.provider).toBe('none');
      expect(initial.llm.enabled).toBe(false);

      const initialPublic = await store.getPublicSettings();
      expect(initialPublic.llm.hasApiKey).toBe(false);
      expect(initialPublic.llm.apiKeyMasked).toBeUndefined();
      expect('apiKey' in initialPublic.llm).toBe(false);

      // Save an API key (with surrounding whitespace)
      await store.updateSettings({
        llm: {
          provider: 'openai',
          enabled: true,
          model: 'gpt-4o-mini',
          apiKey: '  sk-test-secret-xyz999  ',
        },
        watchdogEnabled: true,
        watchdogIntervalSeconds: 45,
      });

      const full = await store.getSettings();
      expect(full.llm.apiKey).toBe('sk-test-secret-xyz999');

      const pub = await store.getPublicSettings();
      expect(pub.llm.hasApiKey).toBe(true);
      expect(pub.llm.apiKeyMasked).toBe('sk-***999');
      expect(JSON.stringify(pub)).not.toContain('sk-test-secret-xyz999');
      expect(maskSettings(full)).toEqual(pub);

      // Updating other LLM fields WITHOUT passing apiKey MUST preserve existing apiKey
      await store.updateSettings({
        llm: {
          model: 'gpt-4.1-mini',
        },
        maxRetries: 4,
      });

      const afterPartial = await store.getSettings();
      expect(afterPartial.llm.model).toBe('gpt-4.1-mini');
      expect(afterPartial.llm.provider).toBe('openai');
      expect(afterPartial.llm.apiKey).toBe('sk-test-secret-xyz999');
      expect(afterPartial.maxRetries).toBe(4);
      expect(afterPartial.watchdogIntervalSeconds).toBe(45);

      // Explicitly passing empty string clears the stored apiKey
      await store.updateSettings({
        llm: {
          apiKey: '',
        },
      });
      const afterClear = await store.getSettings();
      expect(afterClear.llm.apiKey).toBeUndefined();
      const pubAfterClear = await store.getPublicSettings();
      expect(pubAfterClear.llm.hasApiKey).toBe(false);
      expect(pubAfterClear.llm.apiKeyMasked).toBeUndefined();
    });
  });
});
