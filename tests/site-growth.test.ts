import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, createDefaultToolExecutor, type CreateAppOptions, type UnlatchApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { UnsafeUrlError } from '../src/server/discovery/fetcher.js';
import { createSiteGrower, type SiteGrowerOptions } from '../src/server/growth/siteGrower.js';
import { listBranches } from '../src/server/mcp/explorePage.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { createSessionVault } from '../src/server/store/sessionVault.js';
import type { McpToolExecutor } from '../src/server/mcp/mcpServerFactory.js';
import { createWatchdogScheduler } from '../src/server/watchdog/scheduler.js';
import { findBranch, liveTools, TREE_LIMITS } from '../src/shared/siteTree.js';
import { isBranchDisallowed } from '../src/shared/robots.js';
import type { SiteBlueprint, SiteBranch, StudioEvent, ToolSpec } from '../src/shared/types.js';
import { redesignedList, startCyclicSite, type CyclicSite } from './helpers/cyclicSite.js';

const SLUG = 'cyclic';
const names = (tools: ToolSpec[] = []) => tools.map((tool) => tool.name);
const rejection = (statusCode: number) => expect.objectContaining({ name: 'GrowthError', statusCode });

describe('site growth', () => {
  let web: CyclicSite;
  let home: SiteBlueprint;
  let dataDir: string;
  let store: BlueprintStore;
  let events: StudioEvent[];
  let clock: number;

  beforeAll(async () => {
    web = await startCyclicSite();
    const discovered = await discoverSite({
      url: `${web.baseUrl}/`,
      allowLocalhost: true,
      useHeadless: false,
    });
    home = {
      ...discovered,
      slug: SLUG,
      useHeadless: false,
      published: { robotsReadAt: '2026-12-30T12:00:00.000Z', rules: [] },
    };
  });

  afterAll(() => web.close());

  beforeEach(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-growth-'));
    store = createBlueprintStore(dataDir);
    await store.saveSite(home);
    events = [];
    clock = Date.parse('2026-12-30T12:00:00.000Z');
    web.requests.clear();
    web.overrides.clear();
  });

  afterEach(() => fsp.rm(dataDir, { recursive: true, force: true }));

  const createGrower = (options: Partial<SiteGrowerOptions> = {}) =>
    createSiteGrower({
      store,
      discoverSiteFn: discoverSite,
      executeToolFn: createDefaultToolExecutor(store),
      eventBus: { emit: (event: StudioEvent) => events.push(event) } as never,
      pauseMs: 0,
      now: () => clock,
      ...options,
    });

  const load = async () => (await store.getSite(SLUG))!;
  const branchOf = async (pattern: string) => findBranch((await load()).tree!, pattern)!;
  const edit = (change: (site: SiteBlueprint) => Partial<SiteBlueprint>) =>
    store.mutateSite(SLUG, (site) => ({ ...site, ...change(site) }), {});
  const fakeBranches = (count: number, extra: Partial<SiteBranch>) =>
    edit(({ tree }) => ({
      tree: [
        ...tree!,
        ...Array.from({ length: count }, (_, index) => ({
          ...tree![1],
          id: `fake_${index}`,
          pattern: `/fake/${index}`,
          state: 'empty' as const,
          exploredAt: new Date(clock).toISOString(),
          ...extra,
        })),
      ],
    }));

  it('finishes on a site full of loops', async () => {
    const grower = createGrower();
    for (let rounds = 0; ; rounds++) {
      expect(rounds).toBeLessThan(TREE_LIMITS.explored);
      const { tree } = await load();
      const growable = tree!.find((branch) => {
        const parent = tree!.find((other) => other.id === branch.parentId);
        return branch.state === 'unexplored' && ['live', 'split'].includes(parent!.state);
      });
      if (!growable) break;
      const { branch } = await grower.grow(SLUG, growable.id, 'user');
      if (branch.state === 'pending') await grower.approve(SLUG, branch.id);
    }

    const site = await load();
    const tree = site.tree!;
    const root = tree[0];
    const state = (pattern: string) => findBranch(tree, pattern)?.state;
    const patterns = tree.map((branch) => branch.pattern);
    expect(new Set(patterns).size).toBe(patterns.length);
    expect(patterns).toEqual(expect.arrayContaining(['/cat/{slug}', '/item/{slug}', '/cal/{slug}/{slug2}', '/mix/a']));
    expect(patterns.filter((pattern) => pattern === '/')).toHaveLength(1);
    expect(['/cat/{slug}', '/item/{slug}', '/cal/{slug}/{slug2}'].map(state)).toEqual(['live', 'live', 'live']);
    for (const pattern of ['/old', '/copy']) {
      expect(findBranch(tree, pattern)).toMatchObject({ state: 'duplicate', duplicateOf: root.id });
    }
    expect(state('/docs')).toBe('live');
    expect(patterns).not.toContain('/docs/intro');
    expect(state('/logout')).toBe('skipped');
    expect(web.requests.has('/logout')).toBe(false);

    for (let branch of tree) {
      for (let steps = 0; branch.parentId; steps++) {
        expect(steps).toBeLessThan(tree.length);
        branch = tree.find((other) => other.id === branch.parentId)!;
      }
      expect(branch.id).toBe(root.id);
    }
    expect(new Set(names(site.tools)).size).toBe(site.tools.length);
  });

  it('makes no request for an explored branch', async () => {
    const grower = createGrower();
    const first = await grower.grow(SLUG, '/cat/{slug}', 'user');
    const before = web.total();
    expect(await grower.grow(SLUG, `${web.baseUrl}/cat/z`, 'agent')).toEqual(first);
    expect((await grower.grow(SLUG, '/', 'user')).branch.id).toBe(home.tree![0].id);
    expect(web.total()).toBe(before);
  });

  it('opens only the example pages', async () => {
    const grower = createGrower();
    await grower.grow(SLUG, '/cat/{slug}', 'user');
    expect(Object.fromEntries(web.requests)).toEqual({ '/cat/a': 2, '/cat/e': 2, '/': 1 });
    web.requests.clear();
    await grower.grow(SLUG, '/cal/{slug}/{slug2}', 'user');
    expect(Object.fromEntries(web.requests)).toEqual({ '/cal/2026/1': 2 });
  });

  it('grows one tool per pattern', async () => {
    const grower = createGrower();
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    const { site } = await grower.approve(SLUG, branch.id);
    const grown = site.tools.filter((tool) => tool.branchId === branch.id);
    expect(names(grown)).toEqual(['list_cat']);
    expect(grown[0].urlTemplate).toBe(`${web.baseUrl}/cat/{slug}`);
    expect(grown[0].params[0]).toMatchObject({ name: 'slug', in: 'path', required: true, defaultValue: 'a' });
    expect(grown[0].params[0].description).toContain('a, b, c');
    expect(names(site.tools.slice(0, home.tools.length))).toEqual(names(home.tools));

    const result = await createDefaultToolExecutor(store)(site, 'list_cat', { slug: 'c' });
    expect(result.ok).toBe(true);
    const items = result.data as Record<string, unknown>[];
    expect(items.map((item) => item.title)).toEqual(
      [23, 24, 25, 26, 27, 28].map((item) => `Item number ${item}`),
    );
  });

  it('keeps user and proposed growth pending until approved', async () => {
    await edit(() => ({ agentGrowth: 'auto' }));
    const grower = createGrower();
    const byUser = await grower.grow(SLUG, '/cat/{slug}', 'user');
    expect(byUser.branch).toMatchObject({ state: 'pending', grownBy: 'user', exploredAt: new Date(clock).toISOString() });
    expect(byUser.branch.sampleItems).toHaveLength(3);
    expect(events.map((event) => event.type)).toEqual(['site_updated']);

    await edit(() => ({ agentGrowth: undefined }));
    const { site, branch } = await grower.grow(SLUG, '/mix/{slug}', 'agent').then(() =>
      grower.grow(SLUG, '/mix/a', 'agent'),
    );
    expect(branch).toMatchObject({ state: 'pending', grownBy: 'agent' });
    expect(names(branch.proposedTools)).toEqual(['list_a']);
    expect(names(liveTools(site))).toEqual(names(home.tools));
    expect(events.at(-1)).toMatchObject({ type: 'pending_growth', siteSlug: SLUG, data: { branchId: branch.id } });

    const approved = await grower.approve(SLUG, branch.id);
    expect(approved.branch.state).toBe('live');
    expect(approved.branch.proposedTools).toBeUndefined();
    expect(names(liveTools(approved.site))).toContain('list_a');
    expect(events.at(-1)!.type).toBe('site_updated');
    await expect(grower.approve(SLUG, branch.id)).rejects.toEqual(rejection(409));
  });

  it('stores links to new pages while the branch is still pending', async () => {
    const grower = createGrower();
    const { site, branch } = await grower.grow(SLUG, '/item/{slug}', 'user');
    const copy = findBranch(site.tree!, '/copy')!;
    expect(copy).toMatchObject({ parentId: branch.id, depth: 2, linkCount: 1 });
    await expect(grower.grow(SLUG, copy.id, 'user')).rejects.toEqual(rejection(409));
  });

  it('puts auto growth live, except with a saved session', async () => {
    await edit(() => ({ agentGrowth: 'auto' }));
    const sessionVault = createSessionVault(dataDir);
    const grower = createGrower({ sessionVault });
    const auto = await grower.grow(SLUG, '/cat/{slug}', 'agent');
    expect(auto.branch.state).toBe('live');
    expect(names(auto.site.tools)).toContain('list_cat');

    await sessionVault.saveSession(home.id, { cookies: [], origins: [] });
    const proposed = await grower.grow(SLUG, '/item/{slug}', 'agent');
    expect(proposed.branch.state).toBe('pending');
    expect(names(proposed.site.tools)).toEqual(names(auto.site.tools));
  });

  it('treats a saved login header like a saved session', async () => {
    await edit(() => ({ agentGrowth: 'auto', headers: { 'X-Lang': 'en' } }));
    const grower = createGrower();
    expect((await grower.grow(SLUG, '/cat/{slug}', 'agent')).branch.state).toBe('live');
    await edit(() => ({ headers: { COOKIE: 'sid=abc' } }));
    expect((await grower.grow(SLUG, '/item/{slug}', 'agent')).branch.state).toBe('pending');
    await edit(() => ({ headers: { 'X-Api-Key': 'made-up' } }));
    expect((await grower.grow(SLUG, '/cal/{slug}/{slug2}', 'agent')).branch.state).toBe('pending');
    expect(events.map((event) => event.type)).toEqual(['site_updated', 'pending_growth', 'pending_growth']);
  });

  it('lets only a user explore a switched-off branch', async () => {
    const grower = createGrower();
    const { id } = await branchOf('/cal/{slug}/{slug2}');
    const { site, branch } = await grower.setEnabled(SLUG, id, false);
    expect(await grower.grow(SLUG, id, 'agent')).toEqual({ site, branch });
    expect(web.total()).toBe(0);
    expect((await grower.grow(SLUG, id, 'user')).branch).toMatchObject({ state: 'pending', enabled: false });
  });

  it('skips agent growth whose branch is switched off while it waits', async () => {
    await edit(() => ({ agentGrowth: 'auto' }));
    const waiting = (await branchOf('/item/{slug}')).id;
    let queued: Promise<unknown> | undefined;
    const grower = createGrower({
      discoverSiteFn: async (options) => {
        if (!queued) {
          queued = grower.grow(SLUG, waiting, 'agent');
          await new Promise((resolve) => setTimeout(resolve, 100));
          await grower.setEnabled(SLUG, waiting, false);
        }
        return discoverSite(options);
      },
    });
    const { site } = await grower.grow(SLUG, '/cal/{slug}/{slug2}', 'agent');
    const requests = web.total();
    expect(await queued).toMatchObject({ branch: { state: 'unexplored', enabled: false } });
    expect(web.total()).toBe(requests);
    expect((await load()).version).toBe(site.version);
  });

  it('keeps auto growth pending when its branch is switched off meanwhile', async () => {
    await edit(() => ({ agentGrowth: 'auto' }));
    const { id } = await branchOf('/cat/{slug}');
    const grower = createGrower({
      discoverSiteFn: async (options) => {
        await grower.setEnabled(SLUG, id, false);
        return discoverSite(options);
      },
    });
    const { site, branch } = await grower.grow(SLUG, id, 'agent');
    expect(branch).toMatchObject({ state: 'pending', enabled: false, grownBy: 'agent' });
    expect(names(branch.proposedTools)).toEqual(['list_cat']);
    expect(names(site.tools)).toEqual(names(home.tools));
  });

  it('sends the saved session when exploring', async () => {
    const sessionVault = createSessionVault(dataDir);
    await sessionVault.saveSession(home.id, {
      cookies: [{ name: 'sid', value: 'abc', domain: '127.0.0.1', path: '/', expires: -1 }],
      origins: [],
    });
    const seen: unknown[] = [];
    const grower = createGrower({
      sessionVault,
      discoverSiteFn: (options) => {
        seen.push([options.headers?.cookie, options.storageState?.cookies.length, options.llmConfig]);
        return discoverSite(options);
      },
    });
    await grower.grow(SLUG, '/cal/{slug}/{slug2}', 'agent');
    expect(seen).toEqual([['sid=abc', 1, undefined]]);
  });

  it('rejects growth when it should', async () => {
    const grower = createGrower();
    await expect(grower.grow('nope', '/', 'user')).rejects.toEqual(rejection(404));
    await expect(grower.grow(SLUG, '/nope', 'user')).rejects.toEqual(rejection(404));
    await expect(grower.grow(SLUG, 'https://other.test/cat/a', 'user')).rejects.toEqual(rejection(404));
    await expect(grower.grow(SLUG, '/logout', 'user')).rejects.toEqual(rejection(409));
    await edit(() => ({ agentGrowth: 'off' }));
    await expect(grower.grow(SLUG, '/cat/{slug}', 'agent')).rejects.toEqual(rejection(409));
    expect(web.total()).toBe(0);
  });

  it('limits agent growth to ten branches an hour', async () => {
    await fakeBranches(TREE_LIMITS.agentPerHour, { grownBy: 'agent' });
    const grower = createGrower();
    await expect(grower.grow(SLUG, '/cal/{slug}/{slug2}', 'agent')).rejects.toEqual(rejection(429));
    expect(web.total()).toBe(0);
    clock += 3_600_000;
    expect((await grower.grow(SLUG, '/cal/{slug}/{slug2}', 'agent')).branch.state).toBe('pending');
  });

  it('counts agent growth that is still waiting its turn', async () => {
    await fakeBranches(TREE_LIMITS.agentPerHour - 1, { grownBy: 'agent' });
    const grower = createGrower();
    const results = await Promise.allSettled(
      ['/cal/{slug}/{slug2}', '/cat/{slug}'].map((pattern) => grower.grow(SLUG, pattern, 'agent')),
    );
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({ status: 'rejected', reason: rejection(429) });
  });

  it('limits explored branches but still answers for known ones', async () => {
    await fakeBranches(TREE_LIMITS.explored, {});
    const grower = createGrower();
    await expect(grower.grow(SLUG, '/cat/{slug}', 'user')).rejects.toEqual(rejection(429));
    expect((await grower.grow(SLUG, 'fake_0', 'user')).branch.state).toBe('empty');
    expect(web.total()).toBe(0);
  });

  it('runs one growth for simultaneous requests', async () => {
    const grower = createGrower();
    const [first, second] = await Promise.all([
      grower.grow(SLUG, '/cat/{slug}', 'user'),
      grower.grow(SLUG, `${web.baseUrl}/cat/b`, 'agent'),
    ]);
    expect(second).toEqual(first);
    expect(Object.fromEntries(web.requests)).toEqual({ '/cat/a': 2, '/cat/e': 2, '/': 1 });
  });

  it('grows different branches of a site one after another', async () => {
    let running = 0;
    const grower = createGrower({
      discoverSiteFn: async (options) => {
        expect(++running).toBe(1);
        const found = await discoverSite(options);
        running--;
        return found;
      },
    });
    const grown = await Promise.all(
      ['/cat/{slug}', '/item/{slug}', '/old'].map((pattern) => grower.grow(SLUG, pattern, 'user')),
    );
    expect(grown.map(({ branch }) => branch.state)).toEqual(['pending', 'pending', 'duplicate']);
  });

  it('discards a result whose branch was removed meanwhile', async () => {
    const parent = await branchOf('/item/{slug}');
    await edit(({ tree }) => ({
      tree: [
        ...tree!.map((branch) => (branch.id === parent.id ? { ...branch, state: 'live' as const } : branch)),
        { ...tree![1], id: 'child', parentId: parent.id, pattern: '/cat/a', samples: [`${web.baseUrl}/cat/a`], state: 'unexplored' },
      ],
    }));
    for (const [grown, removed] of [['child', parent.id], ['/mix/{slug}', '/mix/{slug}']]) {
      const target = (await branchOf(removed)).id;
      const grower = createGrower({
        discoverSiteFn: async (options) => {
          await grower.remove(SLUG, target);
          return discoverSite(options);
        },
      });
      await expect(grower.grow(SLUG, grown, 'user')).rejects.toEqual(rejection(409));
      expect(await branchOf(removed)).toMatchObject({ state: 'unexplored' });
    }
    const site = await load();
    expect(findBranch(site.tree!, 'child')).toBeUndefined();
    expect(names(site.tools)).toEqual(names(home.tools));

    const grower = createGrower();
    expect((await grower.grow(SLUG, '/mix/{slug}', 'user')).branch.state).toBe('split');
  });

  it('returns what another process stored meanwhile', async () => {
    const other = createGrower();
    const grower = createGrower({
      discoverSiteFn: async (options) => {
        await other.grow(SLUG, '/cal/{slug}/{slug2}', 'agent');
        return discoverSite(options);
      },
    });
    const { branch } = await grower.grow(SLUG, '/cal/{slug}/{slug2}', 'user');
    expect(branch).toMatchObject({ state: 'pending', grownBy: 'agent' });
    expect(events).toHaveLength(1);
  });

  it('stores an unexpected error as a failed branch', async () => {
    let broken = true;
    const execute = createDefaultToolExecutor(store);
    const grower = createGrower({
      executeToolFn: (...args) => (broken ? Promise.reject(new Error('boom')) : execute(...args)),
    });
    const failed = await grower.grow(SLUG, '/cat/{slug}', 'agent');
    expect(failed.branch).toMatchObject({
      state: 'failed',
      error: 'boom',
      grownBy: 'agent',
      exploredAt: new Date(clock).toISOString(),
    });
    const before = web.total();
    expect(await grower.grow(SLUG, '/cat/{slug}', 'agent')).toEqual(failed);
    expect(web.total()).toBe(before);
    broken = false;
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    expect(branch.state).toBe('pending');
    expect(branch.error).toBeUndefined();
  });

  it('stores a failure when the result itself cannot be saved', async () => {
    const grower = createGrower({
      discoverSiteFn: (options) =>
        discoverSite({ ...options, onPage: ({ url }) => options.onPage?.({ url, links: [{ url: 'broken', text: 'x' }] }) }),
    });
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    expect(branch).toMatchObject({ state: 'failed', grownBy: 'user' });
  });

  it('stores a failure when the saved session cannot be read', async () => {
    const sessionVault = createSessionVault(dataDir);
    sessionVault.loadSession = async () => {
      throw new Error('locked');
    };
    const { branch } = await createGrower({ sessionVault }).grow(SLUG, '/cat/{slug}', 'agent');
    expect(branch).toMatchObject({ state: 'failed', error: 'locked' });
  });

  it('reports a removal even when exploring fails', async () => {
    const parent = await branchOf('/item/{slug}');
    const grower = createGrower({
      executeToolFn: async () => {
        await grower.remove(SLUG, parent.id);
        throw new Error('boom');
      },
    });
    await expect(grower.grow(SLUG, parent.id, 'user')).rejects.toEqual(rejection(409));
    expect((await branchOf('/item/{slug}')).state).toBe('unexplored');
  });

  it('grows addresses with malformed escapes', async () => {
    const odd = ['/100%-free', '/caf%E9/list', '/tag/caf%E9'];
    await edit(({ tree }) => ({
      tree: [
        ...tree!,
        ...odd.map((address, index) => ({
          ...tree![1],
          id: `odd_${index}`,
          pattern: address.replace('/tag/caf%E9', '/tag/{slug}'),
          samples: [web.baseUrl + address],
        })),
      ],
    }));
    const grower = createGrower();
    const free = await grower.grow(SLUG, 'odd_0', 'user');
    expect(names(free.branch.proposedTools)).toEqual(['list_100_free']);
    const menu = await grower.grow(SLUG, 'odd_1', 'user');
    expect(names(menu.branch.proposedTools)).toEqual(['list_list']);
    expect((await grower.grow(SLUG, 'odd_2', 'user')).branch.state).toBe('empty');
  });

  it('splits a pattern whose pages differ', async () => {
    const { site, branch } = await createGrower().grow(SLUG, '/mix/{slug}', 'user');
    expect(branch.state).toBe('split');
    const children = site.tree!.filter((other) => other.parentId === branch.id);
    expect(children.map((child) => child.pattern)).toEqual(['/mix/a', '/mix/b', '/mix/c', '/mix/d', '/mix/e']);
    expect(children[0]).toMatchObject({
      state: 'unexplored',
      depth: branch.depth,
      samples: [`${web.baseUrl}/mix/a`],
      linkCount: 1,
    });
    expect(names(site.tools)).toEqual(names(home.tools));
  });

  it('keeps the better tool when numbered pages differ', async () => {
    const { site, branch } = await createGrower().grow(SLUG, '/doc/{slug}', 'user');
    expect(branch).toMatchObject({ state: 'pending', error: 'Works on some pages only' });
    expect(names(branch.proposedTools)).toEqual(['list_doc']);
    expect(site.tree!.some((other) => other.parentId === branch.id && other.pattern.startsWith('/doc'))).toBe(false);
  });

  it('keeps the better tool when there is no room to split', async () => {
    const { tree } = await load();
    await fakeBranches(TREE_LIMITS.branches - tree!.length, { exploredAt: undefined });
    const { branch, site } = await createGrower().grow(SLUG, '/mix/{slug}', 'user');
    expect(branch).toMatchObject({ state: 'pending', error: 'Works on some pages only' });
    expect(site.tree).toHaveLength(TREE_LIMITS.branches);
  });

  it('treats pages with nothing to extract as empty, not duplicates', async () => {
    const grower = createGrower();
    for (const pattern of ['/blank1', '/blank2']) {
      const { branch } = await grower.grow(SLUG, pattern, 'user');
      expect(branch.state).toBe('empty');
      expect(branch.duplicateOf).toBeUndefined();
    }
  });

  it('compares lists with the home page and with each other', async () => {
    await edit(({ tree }) => ({
      tree: [
        ...tree!,
        { ...tree![1], id: 'copy', pattern: '/copy', samples: [`${web.baseUrl}/copy`] },
        { ...tree![1], id: 'twin', pattern: '/twin', samples: [`${web.baseUrl}/cat/a`] },
        { ...tree![1], id: 'again', pattern: '/again', samples: [`${web.baseUrl}/cat/a`] },
      ],
    }));
    const grower = createGrower();
    const copy = await grower.grow(SLUG, 'copy', 'user');
    expect(copy.branch).toMatchObject({ state: 'duplicate', duplicateOf: copy.site.tree![0].id });
    expect(copy.site.tree![0].contentKeys).toHaveLength(10);
    expect((await grower.grow(SLUG, 'twin', 'user')).branch).toMatchObject({ state: 'pending' });
    expect((await grower.grow(SLUG, 'again', 'user')).branch).toMatchObject({ state: 'duplicate', duplicateOf: 'twin' });
    const cat = await grower.grow(SLUG, '/cat/{slug}', 'user');
    expect(cat.branch.state).toBe('pending');
    expect(cat.branch.contentKeys).toHaveLength(6);
    expect(web.requests.get('/')).toBe(1);
  });

  it('marks a redirect as a duplicate of the page it leads to', async () => {
    const { site, branch } = await createGrower().grow(SLUG, '/old', 'user');
    expect(branch).toMatchObject({ state: 'duplicate', duplicateOf: site.tree![0].id });
    expect(branch.proposedTools).toBeUndefined();
    expect(site.tree!.some((other) => other.parentId === branch.id)).toBe(false);
  });

  it('says when a page needs sign-in or leaves the site', async () => {
    const grower = createGrower();
    for (const [pattern, reason] of [['/members', 'sign-in'], ['/away', 'another site']]) {
      const { branch } = await grower.grow(SLUG, pattern, 'user');
      expect(branch).toMatchObject({ state: 'failed', grownBy: 'user', exploredAt: new Date(clock).toISOString() });
      expect(branch.error).toContain(reason);
    }
  });

  it('calls no API of a page that leads to another site', async () => {
    const elsewhere = web.baseUrl.replace('127.0.0.1', 'localhost');
    const message = `The page leads to another site: ${elsewhere}`;
    const api = { url: `${elsewhere}/api`, method: 'GET', statusCode: 200, contentType: 'application/json', itemCountHint: 2 };
    const grower = createGrower({
      discoverSiteFn: (options) =>
        discoverSite({
          ...options,
          useHeadless: true,
          headlessAdapter: {
            fetchHtml: async () => ({ html: '<h1>Away</h1>', finalUrl: `${elsewhere}/`, statusCode: 200, capturedApis: [api] }),
          },
        }),
    });
    const { branch } = await grower.grow(SLUG, '/away', 'user');
    expect(branch).toMatchObject({ state: 'failed', error: message });
    expect(web.requests.has('/api')).toBe(false);
    await edit(() => ({ tree: undefined }));
    await expect(grower.start(SLUG)).rejects.toMatchObject({
      statusCode: 409,
      message: `The home page could not be mapped: ${message}`,
    });
    expect(web.requests.has('/api')).toBe(false);
  });

  it('never opens an action address, even as a stored example', async () => {
    await edit(({ tree }) => ({
      tree: [...tree!, { ...tree![1], id: 'odd', pattern: '/odd', samples: [`${web.baseUrl}/logout`] }],
    }));
    expect((await createGrower().grow(SLUG, 'odd', 'user')).branch.state).toBe('failed');
    expect(web.total()).toBe(0);
  });

  it('opens the safe examples of a branch that was stored with others', async () => {
    const samples = ['abmelden', 'a', 'b', 'logoff'].map((name) => `${web.baseUrl}/cat/${name}`);
    await edit(({ tree }) => ({
      tree: tree!.map((branch) => (branch.pattern === '/cat/{slug}' ? { ...branch, samples } : branch)),
    }));
    expect((await createGrower().grow(SLUG, '/cat/{slug}', 'user')).branch).toMatchObject({ state: 'pending' });
    expect([...web.requests.keys()].filter((path) => path.startsWith('/cat/')).sort()).toEqual(['/cat/a', '/cat/b']);
  });

  it('follows no redirect to an action', async () => {
    web.overrides.set('/gone', { status: 302, location: '/logoff' });
    expect((await createGrower().grow(SLUG, '/gone', 'user')).branch).toMatchObject({
      state: 'failed',
      error: 'The page leads to an address that performs an action, so it was not opened',
    });
    expect(web.requests.has('/logoff')).toBe(false);
  });

  it('lets a user retry a failed branch but not an agent within the hour', async () => {
    const grower = createGrower();
    const failed = await grower.grow(SLUG, '/gone', 'agent');
    expect(failed.branch).toMatchObject({ state: 'failed', grownBy: 'agent' });
    expect(failed.branch.error).toContain('404');
    const before = web.total();
    expect(await grower.grow(SLUG, '/gone', 'agent')).toEqual(failed);
    expect(web.total()).toBe(before);
    expect((await grower.grow(SLUG, '/gone', 'user')).branch.grownBy).toBe('user');
    expect(web.total()).toBeGreaterThan(before);
    const afterUser = web.total();
    clock += 3_600_000;
    await grower.grow(SLUG, '/gone', 'agent');
    expect(web.total()).toBeGreaterThan(afterUser);
  });

  it('calls a page that breaks off or blocks the check failed, not empty', async () => {
    expect((await createGrower().grow(SLUG, '/flaky', 'user')).branch.state).toBe('failed');
    const grower = createGrower({
      executeToolFn: async () => ({ ok: false, validation: {}, errorKind: 'bot_blocked', error: 'Blocked' }) as never,
    });
    expect((await grower.grow(SLUG, '/cat/{slug}', 'user')).branch).toMatchObject({ state: 'failed', error: 'Blocked' });
  });

  it('renames on approval if the name was taken meanwhile', async () => {
    const grower = createGrower();
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    await edit(({ tree, tools }) => ({
      tree: tree!.map((other) =>
        other.id === branch.id
          ? {
              ...other,
              proposedTools: [
                ...branch.proposedTools!,
                { ...branch.proposedTools![0], name: 'list_cat_api', fallbackToolName: 'list_cat' },
              ],
            }
          : other,
      ),
      tools: [...tools, { ...tools[0], id: 'taken', name: 'list_cat' }],
    }));
    const { site } = await grower.approve(SLUG, branch.id);
    const approved = site.tools.filter((tool) => tool.branchId === branch.id);
    expect(names(approved)).toEqual(['list_cat_2', 'list_cat_api']);
    expect(approved[1].fallbackToolName).toBe('list_cat_2');
  });

  it('switches branches off and removes them', async () => {
    await edit(() => ({ agentGrowth: 'auto' }));
    const grower = createGrower();
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'agent');
    const off = await grower.setEnabled(SLUG, branch.id, false);
    expect(off.branch.enabled).toBe(false);
    expect(names(liveTools(off.site))).not.toContain('list_cat');
    const removed = await grower.remove(SLUG, branch.id);
    expect(names(removed.tools)).toEqual(names(home.tools));
    expect(events.map((event) => event.type)).toEqual(['site_updated', 'site_updated', 'site_updated']);

    await expect(grower.remove(SLUG, home.tree![0].id)).rejects.toEqual(rejection(409));
    await expect(grower.approve(SLUG, 'x')).rejects.toEqual(rejection(404));
    await expect(grower.remove(SLUG, 'x')).rejects.toEqual(rejection(404));
    await expect(grower.setEnabled(SLUG, 'x', true)).rejects.toEqual(rejection(404));
  });

  it('maps a site saved without a tree once', async () => {
    await edit(() => ({ tree: undefined }));
    const grower = createGrower();
    const [first, second] = await Promise.all([grower.start(SLUG), grower.start(SLUG)]);
    expect(second).toEqual(first);
    expect(first.tree!.map((branch) => branch.pattern)).toEqual(home.tree!.map((branch) => branch.pattern));
    expect(first.tools).toEqual(home.tools);
    expect(web.requests.get('/')).toBe(1);
    await expect(grower.start('nope')).rejects.toEqual(rejection(404));
  });

  describe('with robots rules', () => {
    beforeEach(() => store.updateSettings({ respectRobots: true }));

    const forbid = (path: string, hoursAgo = 0) =>
      edit(() => ({
        published: {
          robotsReadAt: new Date(clock - hoursAgo * 3_600_000).toISOString(),
          rules: [{ allow: false, path }],
        },
      }));
    const robots = (html: string) => web.overrides.set('/robots.txt', { html, type: 'text/plain' });

    it('keeps agents off disallowed pages', async () => {
      const grower = createGrower();
      const site = (await forbid('/cat/'))!;
      const refusal = await grower.grow(SLUG, '/cat/{slug}', 'agent').catch((err) => err);
      expect(refusal).toEqual(rejection(409));
      expect(refusal.message).toBe("The site's robots.txt asks robots not to open \"/cat/{slug}\"");
      expect(web.total()).toBe(0);
      const listed = (one: SiteBlueprint, rules = one.published!.rules) => listBranches(one, rules).map(({ branch }) => branch);
      expect(listed(site)).not.toContain('/cat/{slug}');
      expect(listed(site)).toContain('/item/{slug}');
      expect(listed(site, [])).toContain('/cat/{slug}');
      expect((await grower.grow(SLUG, '/cat/{slug}', 'user')).branch.state).toBe('pending');
      expect(listed(await load())).toContain('/cat/{slug}');
    });

    it('keeps agents off every page when the rules were cut off', async () => {
      const site = (await edit(() => ({
        published: { robotsReadAt: new Date(clock).toISOString(), rules: [], rulesCut: true },
      })))!;
      await expect(createGrower().grow(SLUG, '/cat/{slug}', 'agent')).rejects.toEqual(rejection(409));
      expect(web.total()).toBe(0);
      expect(isBranchDisallowed(site.published!.rules, site.tree!.find(({ pattern }) => pattern === '/cat/{slug}')!)).toBe(false);
    });

    it('follows the setting at once', async () => {
      const grower = createGrower();
      await forbid('/cat/', 25);
      robots('User-agent: *\nDisallow: /cat/');
      await expect(grower.grow(SLUG, '/cat/{slug}', 'agent')).rejects.toEqual(rejection(409));
      await store.updateSettings({ respectRobots: false });
      web.requests.clear();
      clock += 25 * 3_600_000;
      expect((await grower.grow(SLUG, '/cat/{slug}', 'agent')).branch.state).toBe('pending');
      expect(web.requests.has('/robots.txt')).toBe(false);
    });

    it('does not follow an agent page to a disallowed address', async () => {
      const grower = createGrower();
      await edit(() => ({ agentGrowth: 'auto' }));
      await forbid('/private');
      web.overrides.set('/docs', { status: 302, location: '/private' });
      web.overrides.set('/private', { html: redesignedList('Private', [1, 2, 3, 4, 5]) });
      const { branch, site } = await grower.grow(SLUG, '/docs', 'agent');
      expect(branch).toMatchObject({ state: 'failed', error: expect.stringContaining('asks robots not to open') });
      expect(names(site.tools)).toEqual(names(home.tools));
      expect(web.requests.has('/private')).toBe(false);
      expect((await grower.grow(SLUG, '/docs', 'user')).branch.state).toBe('pending');
    });

    it('uses the allowed examples of a mixed branch', async () => {
      await forbid('/cat/a');
      for (const by of ['user', 'agent'] as const) {
        const grower = createGrower();
        const { branch } = await grower.grow(SLUG, '/cat/{slug}', by);
        expect(branch.state).toBe('pending');
        expect(branch.proposedTools![0].params[0].defaultValue).toBe('b');
        await grower.remove(SLUG, branch.id);
      }
      expect(web.requests.has('/cat/a')).toBe(false);
    });

    it('leaves live branches alone', async () => {
      const grower = createGrower();
      const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
      await grower.approve(SLUG, branch.id);
      const site = (await forbid('/cat/'))!;
      expect((await createDefaultToolExecutor(store)(site, 'list_cat', { slug: 'c' })).ok).toBe(true);
      expect((await grower.grow(SLUG, '/cat/{slug}', 'agent')).branch.state).toBe('live');
      expect(listBranches(site, site.published!.rules)).toContainEqual(expect.objectContaining({ branch: '/cat/{slug}', state: 'live' }));
    });

    it('refreshes old rules for agents', async () => {
      const grower = createGrower();
      await forbid('/cat/', 25);
      robots('User-agent: *\nDisallow: /item/');
      expect((await grower.grow(SLUG, '/cat/{slug}', 'agent')).branch.state).toBe('pending');
      await expect(grower.grow(SLUG, '/item/{slug}', 'agent')).rejects.toEqual(rejection(409));
      expect(web.requests.get('/robots.txt')).toBe(1);
      expect((await load()).published).toEqual({
        robotsReadAt: new Date(clock).toISOString(),
        rules: [{ allow: false, path: '/item/' }],
      });

      await forbid('/nothing', 25);
      robots('User-agent: *\nDisallow: /cal/');
      await expect(grower.grow(SLUG, '/cal/{slug}/{slug2}', 'agent')).rejects.toEqual(rejection(409));
      expect(web.requests.has('/cal/2026/1')).toBe(false);
    });

    it('waits an hour when an agent cannot read robots.txt', async () => {
      await edit(() => ({ published: undefined }));
      web.overrides.set('/robots.txt', { status: 503 });
      const grower = createGrower();
      const failed = await grower.grow(SLUG, '/cat/{slug}', 'agent');
      expect(failed.branch).toMatchObject({ state: 'failed', grownBy: 'agent' });
      expect(failed.branch.error).toContain('robots.txt');
      expect(await grower.grow(SLUG, '/cat/{slug}', 'agent')).toEqual(failed);
      expect(Object.fromEntries(web.requests)).toEqual({ '/robots.txt': 1 });
    });

    it('lets agents try again at once when the setting is switched off', async () => {
      const grower = createGrower();
      const grow = async () => (await grower.grow(SLUG, '/docs', 'agent')).branch;
      await forbid('/private');
      web.overrides.set('/docs', { status: 302, location: '/private' });
      web.overrides.set('/private', { html: redesignedList('Private', [1, 2, 3, 4, 5]) });
      expect((await grow()).state).toBe('failed');
      await store.updateSettings({ respectRobots: false });
      expect((await grow()).state).toBe('pending');

      await edit(({ tree }) => ({
        tree: tree!.map((branch) => (branch.pattern === '/docs' ? { ...branch, state: 'unexplored' as const } : branch)),
      }));
      web.overrides.set('/docs', { status: 500 });
      expect((await grow()).state).toBe('failed');
      web.overrides.delete('/docs');
      expect((await grow()).state).toBe('failed');
    });

    it('reads published files while mapping', async () => {
      await edit(() => ({ tree: undefined, published: undefined }));
      robots('User-agent: *\nDisallow: /cat/');
      const { version } = await load();
      const site = await createGrower().start(SLUG);
      expect(site).toMatchObject({ version: version + 1, published: { rules: [{ allow: false, path: '/cat/' }] } });
      expect(web.requests.get('/robots.txt')).toBe(1);
    });
  });

  it('explores a branch whose example page is named like an action', async () => {
    web.overrides.set('/cat/release', { html: redesignedList('Release', [1, 2, 3, 4, 5]).replaceAll('/item/', '/note/') });
    await edit(({ tree }) => ({
      tree: tree!.map((branch) =>
        branch.pattern === '/cat/{slug}'
          ? { ...branch, samples: ['release', 'update'].map((name) => `${web.baseUrl}/cat/${name}`) }
          : branch,
      ),
    }));
    web.overrides.set('/cat/update', web.overrides.get('/cat/release')!);
    expect((await createGrower().grow(SLUG, '/cat/{slug}', 'user')).branch).toMatchObject({ state: 'pending' });
  });

  it('rolls back branches and tools, but neither agent growth nor the files that were read', async () => {
    const grower = createGrower();
    await edit(() => ({ agentGrowth: 'auto' }));
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    const { version } = (await grower.approve(SLUG, branch.id)).site;
    await grower.remove(SLUG, branch.id);
    const published = { robotsReadAt: '2026-12-31T12:00:00.000Z', rules: [{ allow: false, path: '/x' }] };
    await edit(() => ({ agentGrowth: 'off', published }));

    const { blueprint } = (await store.rollbackSite(home.id, version))!;
    expect(blueprint).toMatchObject({ agentGrowth: 'off', published });
    expect(await load()).toEqual(blueprint);
    expect(findBranch(blueprint.tree!, branch.id)).toMatchObject({ state: 'live' });
    expect((await createDefaultToolExecutor(store)(blueprint, 'list_cat', { slug: 'c' })).ok).toBe(true);
    await expect(grower.grow(SLUG, '/item/{slug}', 'agent')).rejects.toEqual(rejection(409));

    await edit(() => ({ agentGrowth: undefined, published: undefined }));
    const { blueprint: again } = (await store.rollbackSite(home.id, version))!;
    expect(again).not.toHaveProperty('agentGrowth');
    expect(again).not.toHaveProperty('published');
  });

  it('refuses agents before mapping when growth is off', async () => {
    const { version } = (await edit(() => ({ tree: undefined, agentGrowth: 'off' })))!;
    await expect(createGrower().grow(SLUG, '/cat/{slug}', 'agent')).rejects.toEqual(rejection(409));
    expect(web.total()).toBe(0);
    expect(await load()).toMatchObject({ version });
    expect((await load()).tree).toBeUndefined();
  });

  it('lets agents fail to map a home page once an hour, and users any time', async () => {
    await edit(() => ({ tree: undefined, url: `${web.baseUrl}/gone` }));
    const grower = createGrower();
    const attempt = (by: 'user' | 'agent') => grower.grow(SLUG, '/cat/{slug}', by);
    const results = await Promise.allSettled([attempt('agent'), attempt('agent'), attempt('agent')]);
    const reasons = results
      .map((result) => (result as PromiseRejectedResult).reason)
      .sort((a, b) => a.statusCode - b.statusCode);
    expect(reasons).toEqual([rejection(409), rejection(429), rejection(429)]);
    expect(reasons[0].message).toContain('404');
    expect(web.total()).toBe(1);

    await expect(attempt('user')).rejects.toEqual(rejection(409));
    expect(web.total()).toBe(2);
    clock += 3_600_000;
    await expect(attempt('agent')).rejects.toEqual(rejection(409));
    expect(web.total()).toBe(3);

    await edit(() => ({ url: `${web.baseUrl}/` }));
    await grower.start(SLUG);
    await edit(() => ({ tree: undefined }));
    expect((await attempt('agent')).branch.state).toBe('pending');
  });

  it('does not map a home page that asks for sign-in', async () => {
    await edit(() => ({ tree: undefined, url: `${web.baseUrl}/members` }));
    const grower = createGrower();
    await expect(grower.start(SLUG)).rejects.toMatchObject({ statusCode: 409, message: 'The page needs sign-in' });
    expect((await load()).tree).toBeUndefined();
    await expect(grower.grow(SLUG, '/', 'agent')).rejects.toEqual(rejection(429));

    await edit(() => ({ url: `${web.baseUrl}/login` }));
    expect((await grower.start(SLUG)).tree![0]).toMatchObject({ pattern: '/login', state: 'live' });
  });

  it('prefers examples without a page number', async () => {
    const grower = createGrower();
    const { id } = await branchOf('/cat/{slug}');
    const setSamples = (paths: string[]) =>
      edit(({ tree }) => ({
        tree: tree!.map((branch) =>
          branch.id === id ? { ...branch, samples: paths.map((address) => `${web.baseUrl}/cat/${address}`) } : branch,
        ),
      }));
    for (const paged of ['e/page/2', 'a/page/2']) {
      await setSamples(['a', 'b', 'c', 'd', 'e', paged]);
      const { branch } = await grower.grow(SLUG, id, 'user');
      expect(branch.state).toBe('pending');
      expect(branch.error).toBeUndefined();
      expect(branch.proposedTools![0].urlTemplate).toBe(`${web.baseUrl}/cat/{slug}`);
      await grower.remove(SLUG, id);
    }
    await setSamples(['e/page/2']);
    const { branch } = await grower.grow(SLUG, id, 'user');
    expect(branch.proposedTools![0].urlTemplate).toBe(`${web.baseUrl}/cat/{slug}/page/2`);
  });

  it('keeps one place for a page reached by redirect', async () => {
    const grower = createGrower();
    const landedUrl = `${web.baseUrl}/docs/intro`;
    const { site, branch } = await grower.grow(SLUG, '/docs', 'user');
    expect(branch).toMatchObject({ state: 'pending', landedUrl });
    expect(names(branch.proposedTools)).toEqual(['get_docs']);
    expect(site.tree).toHaveLength(home.tree!.length);
    const before = web.total();
    expect((await grower.grow(SLUG, landedUrl, 'agent')).branch).toEqual(branch);
    expect(web.total()).toBe(before);

    const removed = await grower.remove(SLUG, branch.id);
    expect(findBranch(removed.tree!, '/docs')!.landedUrl).toBeUndefined();
    await edit(({ tree }) => ({
      tree: [...tree!, { ...tree![1], id: 'intro', pattern: '/docs/intro', samples: [landedUrl] }],
    }));
    expect((await grower.grow(SLUG, '/docs', 'user')).branch).toMatchObject({
      state: 'duplicate',
      duplicateOf: 'intro',
    });
  });

  it('keeps the JSON tool and a new search on single pages only', async () => {
    const grower = createGrower({
      discoverSiteFn: async (options) => {
        const found = await discoverSite(options);
        const main = found.tools[0];
        return {
          ...found,
          useHeadless: true,
          tools: [
            ...found.tools,
            { ...main, name: 'api', sourceMode: 'json_api', urlTemplate: `${web.baseUrl}/api`, fallbackToolName: main.name },
            {
              ...main,
              name: 'find',
              kind: 'search',
              urlTemplate: `${web.baseUrl}/find`,
              params: [{ name: 'query', type: 'string', description: '', required: false, in: 'query' }],
            },
          ],
        };
      },
      executeToolFn: async () => ({ ok: true, data: [], validation: {} }) as never,
    });
    const patterned = await grower.grow(SLUG, '/cat/{slug}', 'user');
    expect(names(patterned.branch.proposedTools)).toEqual(['list_cat', 'search_cat']);

    const { branch } = await grower.grow(SLUG, '/flaky', 'user');
    expect(names(branch.proposedTools)).toEqual(['list_flaky', 'list_flaky_api']);
    expect(branch.proposedTools![1]).toMatchObject({
      fallbackToolName: 'list_flaky',
      urlTemplate: `${web.baseUrl}/api`,
      branchId: branch.id,
    });
    expect(branch.proposedTools!.every((tool) => tool.useHeadless)).toBe(true);
  });

  it('uses the JSON tool alone when a single page has no other', async () => {
    const grower = createGrower({
      discoverSiteFn: async (options) => {
        const found = await discoverSite(options);
        const api = { ...found.tools[0], sourceMode: 'json_api' as const, urlTemplate: `${web.baseUrl}/api` };
        return { ...found, tools: [api] };
      },
      executeToolFn: async () => ({ ok: true, data: [], validation: {} }) as never,
    });
    const single = await grower.grow(SLUG, '/flaky', 'user');
    expect(names(single.branch.proposedTools)).toEqual(['list_flaky_api']);
    expect((await grower.grow(SLUG, '/cat/{slug}', 'user')).branch.state).toBe('empty');
  });

  it('renders a tool in the browser when only that tool needs it', async () => {
    const rendered: string[] = [];
    const site = { ...home, tools: [{ ...home.tools[0], useHeadless: true }, { ...home.tools[0], name: 'plain' }] };
    for (const toolName of [home.tools[0].name, 'plain']) {
      await executeTool({
        blueprint: site,
        toolName,
        allowLocalhost: true,
        fetchOptions: {
          headlessAdapter: {
            fetchHtml: async (url) => {
              rendered.push(toolName);
              return { html: '<main></main>', finalUrl: url, statusCode: 200 };
            },
          },
        },
      });
    }
    expect([...new Set(rendered)]).toEqual([home.tools[0].name]);
  });

  it('falls back to the list of the page a search belongs to', async () => {
    const { branch } = await createGrower().grow(SLUG, '/cat/{slug}', 'user');
    web.overrides.set('/search', { html: '<main><h1>Nothing here</h1></main>' });
    const search: ToolSpec = {
      ...home.tools[0],
      branchId: branch.id,
      name: 'find',
      kind: 'search',
      urlTemplate: `${web.baseUrl}/search`,
      params: [{ name: 'query', in: 'query', type: 'string', required: true, description: 'Words' }],
    };
    const { data } = await executeTool({
      blueprint: { ...(await load()), tools: [search] },
      toolName: 'find',
      params: { query: 'Item number' },
      allowLocalhost: true,
    });
    expect(JSON.stringify(data)).toContain('Item number 11');
  });

  const growCategories = async () => {
    const grower = createGrower();
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    await grower.approve(SLUG, branch.id);
    web.requests.clear();
    return { grower, branch };
  };
  const redesignCategory = (letter: string, first: number) =>
    web.overrides.set(`/cat/${letter}`, {
      html: redesignedList(`Category ${letter}`, [0, 1, 2, 3, 4, 5].map((offset) => first + offset)),
    });
  const call = async (params: Record<string, unknown>, toolName = 'list_cat') =>
    createDefaultToolExecutor(store)(await load(), toolName, params);

  const withServer = async (
    options: Parameters<typeof createApp>[0],
    use: (post: (address: string, body?: unknown) => Promise<unknown>, app: ReturnType<typeof createApp>) => Promise<void>,
  ) => {
    const app = createApp({ store, allowLocalhost: true, ...options });
    const server = app.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };
    const post = async (address: string, body: unknown = {}) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/${address}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return response.json();
    };
    try {
      await use(post, app);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await app.close();
    }
  };

  it('a mistyped value does not affect the site', async () => {
    await growCategories();
    redesignCategory('c', 23);
    web.overrides.set('/cat/d', { html: '<html><body><p>Nothing here</p></body></html>' });
    const before = await load();
    for (const healPolicy of [undefined, 'propose'] as const) {
      const { version } = (await edit(() => ({ healPolicy })))!;
      expect((await call({ slug: 'nope' })).ok).toBe(false);
      expect((await call({ slug: 'd' })).ok).toBe(false);
      await expect(call({ slug: '' })).rejects.toThrow('"slug" must not be empty');
      await call({ query: 'matches nothing' });
      const redesigned = await call({ slug: 'c' });
      expect(redesigned.ok).toBe(healPolicy === undefined);
      const after = await load();
      expect(after).toMatchObject({ status: before.status, version });
      expect(after.lastError).toBe(before.lastError);
      expect(after.tools).toEqual(before.tools);
      expect(await store.listHealEvents()).toEqual([]);
    }
  });

  it('a value that works does not hide a failure', async () => {
    await growCategories();
    await store.updateSiteStatus(home.id, { status: 'degraded', lastError: 'boom' });
    expect((await call({ slug: 'b' })).ok).toBe(true);
    expect(await load()).toMatchObject({ status: 'degraded', lastError: 'boom' });
  });

  it('looking up an item by name on a grown page leaves the site alone', async () => {
    const grower = createGrower();
    const { branch } = await grower.grow(SLUG, '/item/{slug}', 'user');
    const { site } = await grower.approve(SLUG, branch.id);
    web.overrides.set('/', { status: 404, html: 'Not found' });
    const [{ name }] = site.tools.filter((tool) => tool.branchId === branch.id);
    expect((await call({ query: 'Item number 3' }, name)).ok).toBe(false);
    expect(await load()).toEqual(site);
  });

  it('default values still save repairs', async () => {
    const { branch } = await growCategories();
    redesignCategory('a', 11);
    for (const params of [{}, { slug: 'a' }]) {
      const before = await load();
      const result = await call(params);
      expect(result).toMatchObject({ ok: true, healed: true });
      const after = await load();
      expect(after).toMatchObject({ status: 'healed', version: before.version + 1 });
      const healed = after.tools.find((tool) => tool.name === 'list_cat')!;
      expect(healed.branchId).toBe(branch.id);
      expect(healed.containerSelector).not.toBe(before.tools.find((tool) => tool.name === 'list_cat')!.containerSelector);
      await edit(() => ({ tools: before.tools }));
    }
    expect(await store.listHealEvents()).toHaveLength(2);
  });

  it('announces a repair only when it was saved', async () => {
    await growCategories();
    redesignCategory('a', 11);
    redesignCategory('c', 23);
    await withServer({}, async (post, { eventBus }) => {
      const heard: string[] = [];
      eventBus.emit = ({ type }) => heard.push(type);
      const invoke = (slug: string) => post(`sites/${SLUG}/tools/list_cat/invoke`, { params: { slug } });
      expect(await invoke('c')).toMatchObject({ ok: true, healed: true });
      await edit(() => ({ healPolicy: 'propose' }));
      expect(await invoke('c')).toMatchObject({ ok: false, errorKind: 'dom_drift' });
      expect(heard).toEqual([]);
      await invoke('a');
      await edit(() => ({ healPolicy: 'auto' }));
      expect(await invoke('a')).toMatchObject({ ok: true, healed: true });
      expect(heard).toEqual(['pending_heal', 'heal_event']);
    });
  });

  it('does not bring back a tool removed while it is being repaired', async () => {
    const { grower, branch } = await growCategories();
    const { updateSiteToolAtomic } = store;
    const broken = { html: '<html><body><p>Nothing here</p></body></html>' };
    for (const { healPolicy, late, page } of [
      { healPolicy: 'auto', late: true },
      { healPolicy: 'auto', late: false },
      { healPolicy: 'propose', late: false },
      { healPolicy: 'auto', late: false, page: broken },
    ] as const) {
      const site = (await edit(() => ({ healPolicy })))!;
      redesignCategory('a', 11);
      if (page) web.overrides.set('/cat/a', page);
      const remove = () => grower.remove(SLUG, branch.id);
      if (late) {
        store.updateSiteToolAtomic = async (...args) => {
          await remove();
          return updateSiteToolAtomic(...args);
        };
      } else {
        await remove();
      }
      const result = await createDefaultToolExecutor(store)(site, 'list_cat', {});
      store.updateSiteToolAtomic = updateSiteToolAtomic;
      expect(result).toMatchObject({ ok: false, healed: false, blueprintVersion: site.version });
      expect(result.error).toContain('removed while it was being repaired');
      expect(result.pendingHealEvent).toBeUndefined();
      const after = await load();
      expect(after.version).toBe(site.version + 1);
      expect(after.status).toBe(site.status);
      expect(names(after.tools)).toEqual(names(home.tools));
      expect(await store.listHealEvents()).toEqual([]);

      web.overrides.clear();
      await grower.grow(SLUG, '/cat/{slug}', 'user');
      expect(names((await grower.approve(SLUG, branch.id)).site.tools)).toEqual([...names(home.tools), 'list_cat']);
    }
  });

  it('does not put an old repair on a tool grown again', async () => {
    const { grower, branch } = await growCategories();
    const stale = await load();
    await grower.remove(SLUG, branch.id);
    await grower.grow(SLUG, '/cat/{slug}', 'user');
    const { site } = await grower.approve(SLUG, branch.id);
    redesignCategory('a', 11);
    await createDefaultToolExecutor(store)(stale, 'list_cat', {});
    expect(await load()).toEqual(site);
  });

  it('refuses to approve a proposal for a removed tool', async () => {
    const { grower, branch } = await growCategories();
    await edit(() => ({ healPolicy: 'propose' }));
    redesignCategory('a', 11);
    const { pendingHealEvent } = await call({});
    const { version } = await grower.remove(SLUG, branch.id);
    await expect(store.approvePendingHeal(SLUG, pendingHealEvent!.id)).rejects.toMatchObject({
      statusCode: 404,
      message: 'Tool "list_cat" no longer exists',
    });
    expect((await load()).version).toBe(version);
    expect(await store.getHealEvent(pendingHealEvent!.id)).toMatchObject({ status: 'pending' });
  });

  it('says a proposal is queued only when it is', async () => {
    await growCategories();
    await edit(() => ({ healPolicy: 'propose' }));
    for (const [letter, first] of [['a', 11], ['c', 23]] as const) redesignCategory(letter, first);
    const other = await call({ slug: 'c' });
    expect(other.error).toBe(
      'Drift detected — repair not saved. Running the tool with its default values queues it for approval',
    );
    expect(other.pendingHealEvent).toBeUndefined();
    expect(await store.listHealEvents()).toEqual([]);
    const queued = await call({});
    expect(queued.error).toBe('Drift detected — heal proposal queued for approval');
    expect(queued.pendingHealEvent).toBeDefined();
    expect(await store.listHealEvents()).toHaveLength(1);

    await edit(({ tools }) => ({
      tools: [
        ...tools,
        {
          ...tools.find((tool) => tool.name === 'list_cat')!,
          id: 'by_url',
          name: 'by_url',
          branchId: undefined,
          urlTemplate: `${web.baseUrl}/cat/b`,
          params: [{ name: 'url', type: 'string', description: '', required: false, in: 'url' }],
        },
      ],
    }));
    const custom = await call({ url: `${web.baseUrl}/cat/c` }, 'by_url');
    expect(custom.error).toBe('Drift detected — repair not saved');
    expect(custom.pendingHealEvent).toBeUndefined();
    expect(await store.listHealEvents()).toHaveLength(1);
  });

  describe('with a JSON tool', () => {
    const items = (first: number) =>
      [0, 1, 2].map((offset) => ({ title: `Entry ${first + offset}`, url: `${web.baseUrl}/item/${first + offset}` }));
    const serve = (address: string, first: number) =>
      web.overrides.set(address, { type: 'application/json', html: JSON.stringify({ items: items(first) }) });
    const field = (name: string, valueType: 'text' | 'url'): ToolSpec['fields'][number] => ({
      ...home.tools[0].fields[0],
      name,
      description: name,
      valueType,
      required: true,
      selector: name,
      strategy: 'json_api',
      jsonPath: name,
    });

    const addApiTool = async (extra: Partial<SiteBranch>, tool: Partial<ToolSpec> = {}) => {
      const branch = { ...home.tree![1], id: 'api', pattern: '/news', samples: [`${web.baseUrl}/news`], state: 'live' as const, ...extra };
      await edit(({ tree, tools }) => ({
        tree: [...tree!, branch],
        tools: [
          ...tools,
          {
            id: 'api_tool',
            name: 'list_news_api',
            description: 'News',
            kind: 'collection',
            method: 'GET',
            sourceMode: 'json_api',
            urlTemplate: `${web.baseUrl}/api/news`,
            itemsJsonPath: 'items',
            params: [{ name: 'query', type: 'string', description: '', required: false, in: 'filter' }],
            fields: [field('title', 'text'), field('url', 'url')],
            branchId: 'api',
            ...tool,
          },
        ],
      }));
    };
    const opened: { url: string; cookie?: string }[] = [];
    const run = async (params: Record<string, unknown> = {}, site?: SiteBlueprint) =>
      executeTool({
        blueprint: site ?? (await load()),
        toolName: 'list_news_api',
        params,
        store,
        sessionVault: createSessionVault(dataDir),
        allowLocalhost: true,
        fetchOptions: {
          headlessAdapter: {
            fetchHtml: async (url, options) => {
              opened.push({ url, cookie: options?.headers?.cookie });
              const api = new URL(url).pathname === '/' ? '/api/home' : '/api/moved';
              return {
                html: '',
                finalUrl: url,
                statusCode: 200,
                capturedApis: [
                  { url: web.baseUrl + api, method: 'GET', statusCode: 200, contentType: 'application/json' },
                ],
              };
            },
          },
        },
      });

    beforeEach(() => {
      opened.length = 0;
      serve('/api/home', 1);
      serve('/api/moved', 50);
    });

    it('finds a lost endpoint on the page the tool came from', async () => {
      await createSessionVault(dataDir).saveSession(home.id, {
        cookies: ['/', '/news', '/landed'].map((address) => ({
          name: `at${address.slice(1)}`,
          value: '1',
          domain: '127.0.0.1',
          path: address,
          expires: -1,
        })),
        origins: [],
      });
      const cases = [
        { extra: {}, tool: {}, page: '/news', api: '/api/moved' },
        { extra: { landedUrl: `${web.baseUrl}/landed` }, tool: {}, page: '/landed', api: '/api/moved' },
        { extra: {}, tool: { branchId: undefined }, page: '/', api: '/api/home' },
      ];
      for (const { extra, tool, page, api } of cases) {
        opened.length = 0;
        await store.saveSite(home);
        await addApiTool(extra, tool);
        expect(await run()).toMatchObject({ ok: true, healed: true });
        expect(opened).toHaveLength(1);
        expect(opened[0].url).toBe(web.baseUrl + page);
        expect(opened[0].cookie?.split('; ').sort()).toEqual(page === '/' ? ['at=1'] : ['at=1', `at${page.slice(1)}=1`]);
        const healed = (await load()).tools.find(({ name }) => name === 'list_news_api')!;
        expect(healed.urlTemplate).toBe(web.baseUrl + api);
        expect(healed.branchId).toBe('branchId' in tool ? undefined : 'api');
      }
    });

    it('discards the repair of a removed tool', async () => {
      await addApiTool({});
      const site = await load();
      const after = await createGrower().remove(SLUG, 'api');
      for (const reply of [undefined, { type: 'application/json', html: JSON.stringify({ list: items(5) }) }]) {
        if (reply) web.overrides.set('/api/news', reply);
        expect(await run({}, site)).toMatchObject({ ok: false, healed: false });
        expect(await load()).toEqual(after);
        expect(await store.listHealEvents()).toEqual([]);
      }
    });

    it('leaves the status alone after a discarded repair', async () => {
      await addApiTool({}, { fallbackToolName: 'list_news' });
      const site = (await edit(({ tools }) => ({
        status: 'degraded',
        lastError: 'boom',
        tools: [...tools, { ...home.tools[0], id: 'page_tool', name: 'list_news', branchId: 'api' }],
      })))!;
      const after = await createGrower().remove(SLUG, 'api');
      for (const reply of [undefined, { type: 'application/json', html: JSON.stringify({ gone: true }) }]) {
        if (reply) web.overrides.set('/api/news', reply);
        expect(await run({}, site)).toMatchObject({ ok: false, healed: false });
        expect(await load()).toEqual(after);
      }
    });

    it('says a proposal is queued only when it is', async () => {
      await edit(() => ({ healPolicy: 'propose' }));
      await addApiTool({});
      for (const reply of [undefined, { type: 'application/json', html: JSON.stringify({ list: items(5) }) }]) {
        if (reply) web.overrides.set('/api/news', reply);
        expect((await run({ limit: 2 })).error).toContain('repair not saved');
        expect((await run()).error).toContain('queued for approval');
      }
      expect(await store.listHealEvents()).toHaveLength(2);
    });

    it('leaves the site alone for other values', async () => {
      await addApiTool({});
      const before = await load();
      expect((await run({ query: 'Entry' })).ok).toBe(true);
      web.overrides.set('/api/news', { status: 503, html: 'Busy' });
      expect((await run({ query: 'Entry' })).ok).toBe(false);
      web.overrides.set('/api/news', { type: 'application/json', html: JSON.stringify({ gone: true }) });
      await run({ query: 'Entry' });
      expect(await load()).toEqual(before);
      const proposing = await edit(() => ({ healPolicy: 'propose' }));
      web.overrides.delete('/api/news');
      await run({ query: 'Entry' });
      expect(await load()).toEqual(proposing);
      expect(await store.listHealEvents()).toEqual([]);
    });
  });

  describe('health checks', () => {
    const outcomes = new Map<string, Record<string, unknown>>();
    const calls: string[] = [];
    const execute: McpToolExecutor = async (site, toolName) => {
      calls.push(toolName);
      const ok = !outcomes.has(toolName);
      return {
        ok,
        siteId: site.id,
        toolName,
        url: site.url,
        blueprintVersion: site.version,
        data: [],
        itemCount: 1,
        healed: false,
        validation: {},
        ...outcomes.get(toolName),
      } as never;
    };
    const createWatchdog = (executeToolFn: McpToolExecutor = execute, pauseMs: number | undefined = 0) =>
      createWatchdogScheduler({ store, allowLocalhost: true, executeToolFn, pauseMs });
    const round = async (watchdog: ReturnType<typeof createWatchdog>, options?: { full?: boolean }) => {
      calls.length = 0;
      const result = await watchdog.checkSite(await load(), options);
      expect((await load()).status).toBe(result.status);
      return { status: result.status, calls: [...calls] };
    };
    const drift = { errorKind: 'dom_drift', error: 'drifted' };
    const outage = { errorKind: 'transient_http', error: 'HTTP 503' };
    const grownNames = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => `grown_${from + index}`);
    const useGrownTools = (count: number) =>
      edit(({ tree }) => ({
        tree: [
          tree![0],
          ...grownNames(1, count).map((name) => ({ ...tree![1], id: `branch_${name}`, pattern: `/${name}`, state: 'live' as const })),
        ],
        tools: [
          { ...home.tools[0], name: 'home' },
          ...grownNames(1, count).map((name) => ({ ...home.tools[0], id: name, name, branchId: `branch_${name}` })),
        ],
      }));
    const setEnabled = (name: string, enabled: boolean) =>
      createGrower().setEnabled(SLUG, `branch_${name}`, enabled);

    beforeEach(() => outcomes.clear());

    it('checks grown tools in rotation', async () => {
      await useGrownTools(12);
      const watchdog = createWatchdog();
      expect((await round(watchdog)).calls).toEqual(['home', ...grownNames(1, 10)]);
      calls.length = 0;
      await watchdog.runCheckNow();
      expect(calls).toEqual(['home', ...grownNames(11, 12), ...grownNames(1, 8)]);
      calls.length = 0;
      await watchdog.runCheckNow(SLUG);
      expect(calls.sort()).toEqual(['home', ...grownNames(1, 12)].sort());
    });

    it('leaves out tools whose address performs an action', async () => {
      const at = (name: string, address: string) => ({ ...home.tools[0], id: name, name, urlTemplate: web.baseUrl + address });
      await edit(() => ({ tools: [at('buy', '/buy/3'), at('clear', '/cart/clear'), at('cart', '/cart'), at('home', '/')] }));
      expect(await round(createWatchdog(), { full: true })).toEqual({ status: 'healthy', calls: ['cart', 'home'] });
    });

    it('keeps its place when tools come and go', async () => {
      await useGrownTools(12);
      const watchdog = createWatchdog();
      await round(watchdog);
      await createGrower().remove(SLUG, 'branch_grown_10');
      expect((await round(watchdog)).calls).toEqual(['home', ...grownNames(11, 12), ...grownNames(1, 8)]);
    });

    it('covers every live tool when someone asks for a check', async () => {
      await useGrownTools(12);
      await withServer({ executeToolFn: execute }, async (post) => {
        for (const address of [`sites/${SLUG}/check`, 'watchdog/run']) {
          calls.length = 0;
          await post(address);
          expect(calls).toEqual(['home', ...grownNames(1, 12)]);
        }
      });
    });

    it('keeps the last failure of an unchecked tool', async () => {
      await useGrownTools(12);
      const watchdog = createWatchdog();
      outcomes.set('grown_9', drift);
      expect((await round(watchdog)).status).toBe('degraded');
      const skipped = await round(watchdog);
      expect(skipped.calls).not.toContain('grown_9');
      expect(skipped.status).toBe('degraded');
      expect((await load()).lastError).toBe('drifted');
      outcomes.clear();
      const checked = await round(watchdog);
      expect(checked.calls).toContain('grown_9');
      expect(checked.status).toBe('healthy');
    });

    it('forgets a failure once the tool was repaired', async () => {
      await useGrownTools(12);
      const watchdog = createWatchdog();
      outcomes.set('grown_9', drift);
      expect((await round(watchdog)).status).toBe('degraded');
      const repairedAt = new Date().toISOString();
      await store.updateSiteToolAtomic(home.id, 'grown_9', (_, tool) => ({
        tool: { ...tool!, lastVerifiedAt: repairedAt },
        status: 'healed',
        reason: 'Approved',
        source: 'heal_tier2',
      }));
      outcomes.clear();
      const skipped = await round(watchdog);
      expect(skipped.calls).not.toContain('grown_9');
      expect(skipped.status).toBe('healthy');
      expect((await round(watchdog)).calls[1]).toBe('grown_9');
    });

    it('does not count one outage twice', async () => {
      await useGrownTools(20);
      const watchdog = createWatchdog();
      outcomes.set('grown_9', outage);
      expect((await round(watchdog)).status).toBe('healthy');
      expect((await round(watchdog)).status).toBe('healthy');
      expect((await round(watchdog)).status).toBe('degraded');
      await store.updateSiteStatus(home.id, { status: 'healthy' });
      const skipped = await round(watchdog);
      expect(skipped.calls).not.toContain('grown_9');
      expect(skipped.status).toBe('degraded');
    });

    it('does not add an old outage of a grown tool to a new one of a home tool', async () => {
      await useGrownTools(30);
      const watchdog = createWatchdog();
      const statuses: string[] = [];
      for (const failing of ['grown_9', undefined, 'home', undefined, 'home', 'home', undefined]) {
        outcomes.clear();
        if (failing) outcomes.set(failing, outage);
        statuses.push((await round(watchdog)).status);
      }
      expect(statuses).toEqual(['healthy', 'healthy', 'healthy', 'healthy', 'healthy', 'degraded', 'healthy']);
      expect((await load()).lastError).toBeUndefined();
    });

    it('does not let one old outage of a grown tool hold back a recovery', async () => {
      await useGrownTools(20);
      const watchdog = createWatchdog();
      outcomes.set('grown_9', outage).set('home', drift);
      expect((await round(watchdog)).status).toBe('degraded');
      outcomes.clear();
      const skipped = await round(watchdog);
      expect(skipped.calls).not.toContain('grown_9');
      expect(skipped.status).toBe('healthy');
    });

    it('treats tools as unknown after a restart', async () => {
      await useGrownTools(12);
      outcomes.set('grown_12', drift);
      expect((await round(createWatchdog(), { full: true })).status).toBe('degraded');
      expect((await round(createWatchdog())).status).toBe('healthy');
    });

    it('skips switched-off branches', async () => {
      await useGrownTools(3);
      const watchdog = createWatchdog();
      outcomes.set('grown_2', drift);
      expect((await round(watchdog)).status).toBe('degraded');
      await setEnabled('grown_2', false);
      expect(await round(watchdog, { full: true })).toEqual({ status: 'healthy', calls: ['home', 'grown_1', 'grown_3'] });
      await setEnabled('grown_2', true);
      expect((await round(watchdog)).status).toBe('degraded');
      await createGrower().remove(SLUG, 'branch_grown_2');
      expect((await round(watchdog)).status).toBe('healthy');
    });

    it('drops a branch switched off or removed during the round', async () => {
      await useGrownTools(3);
      outcomes.set('grown_1', drift);
      const watchdog = createWatchdog(async (site, toolName, ...rest) => {
        const result = await execute(site, toolName, ...rest);
        if (toolName === 'grown_1') {
          await setEnabled('grown_1', false);
          await createGrower().remove(SLUG, 'branch_grown_2');
        }
        return result;
      });
      expect(await round(watchdog)).toEqual({ status: 'healthy', calls: ['home', 'grown_1', 'grown_3'] });
    });

    it('keeps a branch grown during a check', async () => {
      const { grower } = await growCategories();
      redesignCategory('a', 11);
      const run = createDefaultToolExecutor(store);
      const watchdog = createWatchdog(async (...args) => {
        if (args[1] === 'list_cat') {
          const { branch } = await grower.grow(SLUG, '/item/{slug}', 'user');
          await grower.approve(SLUG, branch.id);
        }
        return run(...args);
      });
      expect((await round(watchdog)).status).toBe('healed');
      const site = await load();
      expect(findBranch(site.tree!, '/item/{slug}')!.state).toBe('live');
      expect(names(site.tools)).toEqual(expect.arrayContaining(['list_cat', 'get_item']));
    });

    describe('when an example page is gone', () => {
      const gone = { status: 404, html: 'Not found' };
      const defaultOf = async (name = 'slug') =>
        (await load()).tools.find((tool) => tool.name === 'list_cat')!.params.find((param) => param.name === name)!
          .defaultValue;
      const live = () => createWatchdog(createDefaultToolExecutor(store));

      it('moves on when an example page is gone', async () => {
        const { branch } = await growCategories();
        web.overrides.set('/cat/a', gone);
        web.overrides.set('/cat/b', { status: 410, html: 'Gone' });
        const before = await load();
        expect((await round(live())).status).toBe('healthy');
        const after = await load();
        expect(await defaultOf()).toBe('c');
        expect(after.version).toBe(before.version + 1);
        expect(after.lastError).toBeUndefined();
        expect(after.tree).toEqual(before.tree);
        expect(after.tools.find((tool) => tool.branchId === branch.id)).toMatchObject({
          name: 'list_cat',
          containerSelector: before.tools.find((tool) => tool.branchId === branch.id)!.containerSelector,
        });
        expect(web.requests.has('/cat/d')).toBe(false);
      });

      it('never requests an action that a redirect leads to', async () => {
        await growCategories();
        web.overrides.set('/cat/a', { status: 302, location: '/logoff' });
        await round(live());
        expect(web.requests.has('/logoff')).toBe(false);
      });

      it('still sees an expired login behind a long sign-in address', async () => {
        await growCategories();
        web.overrides.set('/cat/a', { status: 302, location: `/login?SAMLRequest=${'a'.repeat(2_500)}` });
        const run = createDefaultToolExecutor(store);
        const kinds: unknown[] = [];
        await round(
          createWatchdog(async (...args) => {
            const result = await run(...args);
            if (!result.ok) kinds.push(result.errorKind);
            return result;
          }),
        );
        expect(kinds).toEqual(['auth_expired']);
      });

      it('records the original failure when no example works', async () => {
        await growCategories();
        for (const letter of ['a', 'b', 'c', 'd']) web.overrides.set(`/cat/${letter}`, gone);
        web.overrides.set('/cat/e', { status: 503, html: 'Busy' });
        const { version } = await load();
        const watchdog = live();
        await round(watchdog);
        expect((await round(watchdog)).status).toBe('degraded');
        expect(await defaultOf()).toBe('a');
        expect(await load()).toMatchObject({ version, lastError: expect.stringContaining('404') });
        expect(await store.listHealEvents()).toEqual([]);
      });

      it('does not move on for other failures', async () => {
        await growCategories();
        web.overrides.set('/cat/a', { status: 503, html: 'Busy' });
        await round(live());
        expect(await defaultOf()).toBe('a');
        expect(web.requests.has('/cat/b')).toBe(false);
      });

      const attempts: Record<string, unknown>[] = [];
      const useGoneTools = (count: number, samples: string[], params: string[]) =>
        useGrownTools(count).then(() =>
          edit(({ tree, tools }) => ({
            tree: tree!.map((branch) =>
              branch.parentId
                ? { ...branch, pattern: `/${params.map((name) => `{${name}}`).join('/')}`, samples: samples.map((sample) => `${web.baseUrl}/${sample}`) }
                : branch,
            ),
            tools: tools.map((tool) =>
              tool.branchId
                ? {
                    ...tool,
                    params: params.map((name, index) => ({
                      name,
                      type: 'string' as const,
                      description: '',
                      required: true,
                      in: 'path' as const,
                      defaultValue: samples[0].split('/')[index],
                    })),
                  }
                : tool,
            ),
          })),
        );
      const failing = (
        works: (params: Record<string, unknown>, toolName: string) => boolean,
        pauseMs?: number,
      ) => {
        attempts.length = 0;
        return createWatchdog(async (site, toolName, params, options) => {
          const result = await execute(site, toolName, params, options);
          if (toolName === 'home') return result;
          attempts.push({ toolName, at: performance.now(), ...params });
          return works(params, toolName) ? result : { ...result, ...outage, ok: false, statusCode: 404 } as never;
        }, pauseMs);
      };

      it('changes several values together', async () => {
        await useGoneTools(1, ['2026/1', '2026/2', '2025/3'], ['slug', 'slug2']);
        await round(failing(({ slug }) => slug === '2025'));
        expect(attempts.map(({ slug, slug2 }) => `${slug}/${slug2}`)).toEqual(['2026/1', '2026/2', '2025/3']);
        const { params } = (await load()).tools[1];
        expect(params.map((param) => param.defaultValue)).toEqual(['2025', '3']);
      });

      it('continues a search and then lets other tools go first', async () => {
        const letters = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
        await useGoneTools(5, letters, ['slug']);
        await edit(({ tools }) => ({
          tools: tools.map((tool) => ({
            ...tool,
            params: tool.params.map((param) => (param.name === 'slug' ? { ...param, defaultValue: 'edited' } : param)),
          })),
        }));
        const watchdog = failing((_, toolName) => toolName !== 'grown_1');
        const rounds: string[][] = [];
        for (let count = 0; count < 4; count++) {
          attempts.length = 0;
          await round(watchdog);
          rounds.push(attempts.map(({ toolName, slug }) => (toolName === 'grown_1' ? String(slug) : String(toolName))));
        }
        const others = grownNames(2, 5);
        expect(rounds).toEqual([
          ['edited', ...letters.slice(0, 9)],
          ['edited', 'j', ...others],
          [...others, 'edited', ...letters.slice(0, 5)],
          ['edited', ...letters.slice(5), ...others.slice(0, 4)],
        ]);
      });

      it('pauses before each other example', async () => {
        const gaps = () => attempts.slice(1).map(({ at }, index) => Number(at) - Number(attempts[index].at));
        await useGoneTools(1, ['a', 'b', 'c'], ['slug']);
        await round(failing(({ slug }) => slug === 'c', 60));
        expect(gaps()).toHaveLength(2);
        expect(Math.min(...gaps())).toBeGreaterThan(50);

        await useGoneTools(1, ['a', 'b'], ['slug']);
        const watchdog = createWatchdogScheduler({
          store,
          executeToolFn: async (site, toolName, params) => {
            attempts.push({ at: performance.now() });
            return { ...(await execute(site, toolName, params)), ok: params.slug !== 'a', statusCode: 404 };
          },
        });
        attempts.length = 0;
        await round(watchdog);
        expect(gaps()).toHaveLength(2);
        expect(gaps()[1]).toBeGreaterThan(490);
      });

      it('shares one budget between tools and examples', async () => {
        const letters = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
        await useGoneTools(10, letters, ['slug']);
        const lastGone = failing(({ slug }, toolName) => toolName !== 'grown_10' || slug === 'j');
        const defaults = async () => (await load()).tools.slice(1).map((tool) => tool.params[0].defaultValue);
        await round(lastGone);
        expect(attempts).toHaveLength(10);
        expect(await defaults()).toEqual(Array(10).fill('a'));
        attempts.length = 0;
        await round(lastGone);
        expect(attempts.map(({ toolName }) => toolName)).toEqual(Array(10).fill('grown_10'));
        expect(await defaults()).toEqual([...Array(9).fill('a'), 'j']);

        await useGoneTools(10, letters, ['slug']);
        const all = failing(({ slug }) => slug === 'j');
        await round(all, { full: true });
        expect(attempts).toHaveLength(100);
      });
    });
  });

  describe('over HTTP', () => {
    let app: UnlatchApp;
    let close: (() => Promise<unknown>) | undefined;
    let base: string;

    const open = async (options: CreateAppOptions = {}) => {
      await close?.();
      app = createApp({ store, allowLocalhost: true, ...options });
      const server = app.app.listen(0, '127.0.0.1');
      await new Promise((resolve) => server.once('listening', resolve));
      base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/sites`;
      close = async () => {
        await new Promise((resolve) => server.close(resolve));
        await app.close();
      };
    };

    afterEach(async () => {
      await close?.();
      close = undefined;
    });

    const send = async (method: string, address: string, body?: unknown) => {
      const response = await fetch(`${base}/${address}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const failure = (status: number) => ({ status, body: { error: expect.any(String) } });
    const growLive = async () => {
      const grower = createGrower();
      const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
      await grower.approve(SLUG, branch.id);
      return branch;
    };

    it('starts, grows, approves, switches and removes branches', async () => {
      await edit(() => ({ tree: undefined, agentGrowth: 'auto' }));
      await open();
      const heard: StudioEvent[] = [];
      app.eventBus.emit = (event) => void heard.push(event);

      const started = await send('POST', `${SLUG}/tree/start`);
      expect(started.status).toBe(200);
      const { id } = findBranch(started.body.site.tree, '/cat/{slug}')!;
      const address = `${SLUG}/tree/${id}`;

      const grown = await send('POST', `${address}/grow`);
      expect(grown).toMatchObject({ status: 200, body: { branch: { id, state: 'pending', grownBy: 'user' } } });
      expect(names(grown.body.site.tools)).not.toContain('list_cat');

      const approved = await send('POST', `${address}/approve`);
      expect(approved).toMatchObject({ status: 200, body: { branch: { state: 'live' } } });
      expect(names(approved.body.site.tools)).toContain('list_cat');

      expect(await send('PATCH', address, { enabled: false })).toMatchObject({
        status: 200,
        body: { branch: { enabled: false } },
      });
      expect((await branchOf(id)).enabled).toBe(false);

      const removal = await send('DELETE', address);
      expect(removal.status).toBe(200);
      expect(findBranch(removal.body.site.tree, id)!.state).toBe('unexplored');
      expect(names(removal.body.site.tools)).not.toContain('list_cat');
      expect(heard.map((event) => event.data?.branchId)).toEqual([undefined, id, id, id, id]);
    });

    it('reads published files on request', async () => {
      await open();
      const pages = [1, 2, 3, 4, 5, 6].map((page) => `<loc>${web.baseUrl}/product/x${page}</loc>`);
      web.overrides.set('/sitemap.xml', { html: pages.join('') });
      const { status, body } = await send('POST', `${SLUG}/published`);
      expect(status).toBe(200);
      expect(body.site.published).toMatchObject({ rules: [], sitemapPages: 6 });
      expect(findBranch(body.site.tree, '/product/{slug}')).toMatchObject({ state: 'unexplored', linkCount: 6 });
      expect(await load()).toEqual(body.site);

      web.overrides.set('/robots.txt', { status: 503 });
      expect((await send('POST', `${SLUG}/published`)).body.site.published).toMatchObject({ rules: [], sitemapPages: 6 });
      body.site = await load();
      await store.updateSettings({ respectRobots: true });
      expect(await send('POST', `${SLUG}/published`)).toEqual({
        status: 409,
        body: { error: 'robots.txt could not be read, so nothing else was tried' },
      });
      expect(await load()).toEqual(body.site);
    });

    it('answers growth errors with their status', async () => {
      await open();
      const { tree } = await load();
      const root = `${SLUG}/tree/${tree![0].id}`;
      const branch = `${SLUG}/tree/${findBranch(tree!, '/cat/{slug}')!.id}`;

      expect(await send('POST', 'nope/tree/start')).toEqual(failure(404));
      for (const unknown of ['nope', encodeURIComponent('/cat/{slug}')]) {
        const address = `${SLUG}/tree/${unknown}`;
        expect(await send('POST', `${address}/grow`)).toEqual(failure(404));
        expect(await send('POST', `${address}/approve`)).toEqual(failure(404));
        expect(await send('PATCH', address, { enabled: false })).toEqual(failure(404));
        expect(await send('DELETE', address)).toEqual(failure(404));
      }
      for (const body of [{}, { enabled: 'no' }, { enabled: false, state: 'live' }]) {
        expect(await send('PATCH', branch, body)).toMatchObject({ status: 400 });
      }
      expect(await send('POST', `${branch}/approve`)).toEqual(failure(409));
      expect(await send('DELETE', root)).toEqual(failure(409));
      await fakeBranches(TREE_LIMITS.explored, {});
      expect(await send('POST', `${branch}/grow`)).toEqual(failure(429));
      expect(web.total()).toBe(0);
    });

    it('answers 403 for an unsafe address and leaves other errors to the app', async () => {
      const { tree } = await load();
      for (const [error, status] of [
        [new UnsafeUrlError('Blocked address'), 403],
        [new Error('Disk full'), 500],
      ] as const) {
        await open({ store: { ...store, mutateSite: () => Promise.reject(error) } });
        expect(await send('PATCH', `${SLUG}/tree/${tree![1].id}`, { enabled: false })).toEqual({
          status,
          body: { error: error.message },
        });
      }
    });

    it('saves the agent growth setting but never a tree', async () => {
      await open();
      const { tree } = await load();
      expect(await send('PATCH', SLUG, { agentGrowth: 'auto', tree: [] })).toMatchObject({ status: 200 });
      expect(await load()).toMatchObject({ agentGrowth: 'auto', tree });
      expect(await send('PATCH', SLUG, { agentGrowth: 'always' })).toMatchObject({ status: 400 });
      expect((await load()).agentGrowth).toBe('auto');
    });

    const openDuring = (meanwhile: () => Promise<unknown>) => {
      let pending = true;
      return open({
        store: {
          ...store,
          getSite: async (idOrSlug) => {
            const site = await store.getSite(idOrSlug);
            if (pending) {
              pending = false;
              await meanwhile();
            }
            return site;
          },
        },
      });
    };
    const spare = (): ToolSpec => ({ ...home.tools[0], id: 'tool_spare', name: 'spare' });

    it.each([
      {
        edit: 'a site update',
        request: () => ['PATCH', SLUG, { name: 'Renamed' }] as const,
        status: 200,
        reason: 'Site metadata updated',
        applied: (site: SiteBlueprint) => expect(site.name).toBe('Renamed'),
      },
      {
        edit: 'a new tool',
        request: () => ['POST', `${SLUG}/tools`, { ...spare(), id: 'tool_extra', name: 'extra' }] as const,
        status: 201,
        reason: 'Added custom tool "extra"',
        applied: (site: SiteBlueprint) => expect(names(site.tools)).toContain('extra'),
      },
      {
        edit: 'a changed tool',
        request: () => ['POST', `${SLUG}/tools`, { tool: { ...spare(), description: 'Changed' } }] as const,
        status: 200,
        reason: 'Updated tool "spare"',
        applied: (site: SiteBlueprint) =>
          expect(site.tools.find((tool) => tool.name === 'spare')!.description).toBe('Changed'),
      },
      {
        edit: 'a deleted tool',
        request: () => ['DELETE', `${SLUG}/tools/spare`] as const,
        status: 200,
        reason: 'Deleted tool "spare"',
        applied: (site: SiteBlueprint) => expect(names(site.tools)).not.toContain('spare'),
      },
    ])('keeps a branch grown during $edit', async ({ request, status, reason, applied }) => {
      await edit(({ tools }) => ({ tools: [...tools, spare()] }));
      await openDuring(growLive);
      const [method, address, body] = request();
      expect((await send(method, address, body)).status).toBe(status);
      const site = await load();
      expect(findBranch(site.tree!, '/cat/{slug}')!.state).toBe('live');
      expect(names(site.tools)).toContain('list_cat');
      applied(site);
      expect(await store.listRevisions(site.id)).toContainEqual(expect.objectContaining({ reason, source: 'manual' }));
    });

    it('keeps a branch grown during an API promotion and its tool name', async () => {
      web.overrides.set('/api/items', {
        type: 'application/json',
        html: JSON.stringify({ items: [{ title: 'One' }, { title: 'Two' }, { title: 'Three' }] }),
      });
      const apiUrl = `${web.baseUrl}/api/items`;
      await openDuring(growLive);
      const promoted = await send('POST', `${SLUG}/tools/from-api`, { apiUrl, toolName: 'list_cat' });
      expect(promoted).toMatchObject({ status: 201, body: { tool: { name: 'list_cat_2', urlTemplate: apiUrl } } });
      const site = await load();
      expect(findBranch(site.tree!, '/cat/{slug}')!.state).toBe('live');
      expect(names(site.tools)).toEqual(expect.arrayContaining(['list_cat', 'list_cat_2']));
      expect(site.capturedApis).toContainEqual(expect.objectContaining({ url: apiUrl }));
      expect(await store.listRevisions(site.id)).toContainEqual(expect.objectContaining({
        reason: `Promoted captured JSON API "${apiUrl}" to tool "list_cat_2"`,
        source: 'manual',
      }));
    });

    it('does not bring back the tool of a removed branch', async () => {
      const branch = await growLive();
      const tool = (await load()).tools.find(({ branchId }) => branchId === branch.id)!;
      await open();
      expect(await send('POST', `${SLUG}/tools`, { tool })).toMatchObject({ status: 200 });
      await openDuring(() => createGrower().remove(SLUG, branch.id));
      expect(await send('POST', `${SLUG}/tools`, { tool })).toEqual(failure(409));
      expect(names((await load()).tools)).not.toContain(tool.name);
    });
  });
});
