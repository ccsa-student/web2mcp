import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultToolExecutor } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { createSiteGrower, type SiteGrowerOptions } from '../src/server/growth/siteGrower.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { createSessionVault } from '../src/server/store/sessionVault.js';
import { findBranch, liveTools, TREE_LIMITS } from '../src/shared/siteTree.js';
import type { SiteBlueprint, SiteBranch, StudioEvent, ToolSpec } from '../src/shared/types.js';
import { startCyclicSite, type CyclicSite } from './helpers/cyclicSite.js';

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
    home = { ...discovered, slug: SLUG, useHeadless: false };
  });

  afterAll(() => web.close());

  beforeEach(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-growth-'));
    store = createBlueprintStore(dataDir);
    await store.saveSite(home);
    events = [];
    clock = Date.parse('2026-12-30T12:00:00.000Z');
    web.requests.clear();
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
    await edit(() => ({ headers: { authorization: 'Bearer abc' } }));
    expect((await grower.grow(SLUG, '/cal/{slug}/{slug2}', 'agent')).branch.state).toBe('pending');
    expect(events.map((event) => event.type)).toEqual(['site_updated', 'pending_growth', 'pending_growth']);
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

  it('never opens an action address, even as a stored example', async () => {
    await edit(({ tree }) => ({
      tree: [...tree!, { ...tree![1], id: 'odd', pattern: '/odd', samples: [`${web.baseUrl}/logout`] }],
    }));
    expect((await createGrower().grow(SLUG, 'odd', 'user')).branch.state).toBe('failed');
    expect(web.total()).toBe(0);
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
    expect(Object.fromEntries(web.requests)).toEqual({ '/': 1 });
    await expect(grower.start('nope')).rejects.toEqual(rejection(404));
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
    expect(rendered).toEqual([home.tools[0].name]);
  });
});
