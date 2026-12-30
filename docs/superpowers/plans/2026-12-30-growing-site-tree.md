# Growing Site Tree Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let one site's MCP server gain tools page by page, grown by the user in Studio or by an agent, without ever looping.

**Architecture:** Pure modules turn links into URL patterns and keep a flat branch list with parent IDs on `SiteBlueprint`. One grower service does all fetching and saves through a new atomic store method. Studio routes and the `explore_page` MCP tool are thin callers of that service.

**Tech Stack:** TypeScript, cheerio, Express, zod, `@modelcontextprotocol/sdk`, React, vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-30-growing-site-tree-design.md`

## Global Constraints

- No comments in `src/**`, `tests/**` or `scripts/**` (`tests/no-comments.test.ts` enforces it). Keep code minimal.
- Limits: depth 3, 60 branches, 25 explored branches, 10 agent growths per hour, 500 ms between example pages, up to 2 examples fetched per growth, 10 split children.
- Duplicate threshold: 0.8 of the larger list. Empty lists never match.
- Agent growth defaults to `propose`; a saved session forces `propose`.
- `tree` and `agentGrowth` are optional, so existing `data/` files keep loading.
- Windows PowerShell 5.1: `npx.cmd` / `npm.cmd`, `;` not `&&`.
- Commit steps apply only if the user has approved committing.

## Review Focus

1. A link with a malformed escape (`/tag/%E0%A4%A`): skipped, discovery still succeeds. (Task 1)
2. A slug that is already encoded (`/tag/caf%C3%A9`): requested once-encoded, not `%25C3`. (Task 1)
3. Studio and an agent growing the same branch together: one growth, both get its result. (Task 4)
4. A branch removed while it is being grown: result discarded, no orphan tools. (Task 4)
5. A site saved before this feature: opens in Map, serves its tools unchanged. (Tasks 2 and 8)

---

### Task 1: Link patterns

**Files:**
- Create: `src/server/growth/linkPatterns.ts`
- Test: `tests/site-tree.test.ts`

**Interfaces:**
- Produces:
  - `interface PageLink { url: string; text: string }`
  - `canonicalUrl(raw: string): string`
  - `collectPageLinks($: CheerioAPI, pageUrl: string): PageLink[]`: same-origin http(s) links, no asset extensions, unique by canonical URL, keeping the original URL
  - `isActionLink(url: string): boolean`
  - `isPagerLink(link: PageLink): boolean`
  - `patternOf(url: string): string`
  - `matchesPattern(pattern: string, url: string): boolean`
  - `groupLinks(urls: string[]): Map<string, string[]>`
  - `buildPatternTemplate(pattern: string, sampleUrl: string): { urlTemplate: string; params: ToolParam[] }`
  - `paramsForSample(pattern: string, sampleUrl: string): Record<string, string>`

- [ ] **Step 1: Write failing tests**

```ts
const B = 'https://x.test';

it('gives one address to every alias of a page', () => {
  for (const alias of ['/a/', '/a#top', '/a?utm_source=m', '/a/index.html', '//a']) {
    expect(canonicalUrl(B + alias)).toBe(`${B}/a`);
  }
  expect(canonicalUrl(`${B}/s?b=2&a=1`)).toBe(canonicalUrl(`${B}/s?a=1&b=2`));
});

it('ignores page numbers when naming a pattern', () => {
  expect(patternOf(`${B}/page/2/`)).toBe('/');
  expect(patternOf(`${B}/?p=2`)).toBe('/');
  expect(patternOf(`${B}/tag/love/page/1/`)).toBe('/tag/love');
});

it('collapses five or more siblings and any numeric id', () => {
  const tags = ['a', 'b', 'c', 'd', 'e'].map((t) => `${B}/tag/${t}`);
  expect([...groupLinks(tags).keys()]).toEqual(['/tag/{slug}']);
  expect([...groupLinks(tags.slice(0, 4)).keys()]).toHaveLength(4);
  expect([...groupLinks([`${B}/cal/2026/12`]).keys()]).toEqual(['/cal/{slug}/{slug2}']);
  expect([...groupLinks(['news', 'ask', 'show', 'jobs', 'best'].map((s) => `${B}/${s}`)).keys()]).toHaveLength(5);
});

it('matches known patterns but not other file types', () => {
  expect(matchesPattern('/catalogue/{slug}', `${B}/catalogue/book_1/index.html`)).toBe(true);
  expect(matchesPattern('/catalogue/{slug}', `${B}/catalogue/about.html`)).toBe(false);
  expect(matchesPattern('/item?id', `${B}/item?id=9`)).toBe(true);
});

it('recognises links that act, but not articles about acting', () => {
  for (const p of ['/vote?id=1', '/logout.php', '/account/delete', '/delete-account', '/x?action=delete', '/cart']) {
    expect(isActionLink(B + p)).toBe(true);
  }
  expect(isActionLink(`${B}/how-to-delete-files`)).toBe(false);
});

it('builds templates that keep the original address form', () => {
  const t = buildPatternTemplate('/cat/{slug}', `${B}/cat/travel_2/index.html`);
  expect(t.urlTemplate).toBe(`${B}/cat/{slug}/index.html`);
  expect(t.params).toMatchObject([{ name: 'slug', in: 'path', required: true, defaultValue: 'travel_2' }]);
  const q = buildPatternTemplate('/item?id', `${B}/item?id=9`);
  expect(q.params).toMatchObject([{ name: 'id', in: 'query', queryParamName: 'id', defaultValue: '9' }]);
});

it('survives malformed escapes and does not double-encode', () => {
  const $ = cheerio.load('<a href="/tag/%E0%A4%A">bad</a><a href="/tag/caf%C3%A9">ok</a>');
  const links = collectPageLinks($, B);
  expect(links.map((l) => l.text)).toEqual(['ok']);
  expect(paramsForSample('/tag/{slug}', links[0].url)).toEqual({ slug: 'café' });
});
```

- [ ] **Step 2: Run** `npx.cmd vitest run tests/site-tree.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Rules the tests leave open:
  - Tracking keys: `utm_*`, `fbclid`, `gclid`, `ref`. Page tokens: query `page` and `p`; a final path part `page/N`, `page-N` or `page-N.html`.
  - Placeholder at any position: all digits, a UUID, or ending `-digits` / `_digits`. By sibling count: positions after the first only, among URLs with the same length, last-segment extension, query keys and first segment.
  - Action words: `vote logout signout login signin signup register delete remove unsubscribe cart basket checkout flag hide fave submit reply`, allowing `log-out`-style hyphens. Match a whole path segment (minus extension), a segment beginning `word-` or `word_`, a query key, or a query value.
  - Pager link: text is `next`, `prev`, `previous`, `more`, `older`, `newer`, arrows or digits only, or `rel` is `next`/`prev` (resolve `rel` in `collectPageLinks` by setting `text` to it).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(growth): group page links into URL patterns`

### Task 2: Branch tree and which tools are live

**Files:**
- Create: `src/shared/siteTree.ts`, `src/server/growth/treeBuilder.ts`
- Modify: `src/shared/types.ts`, `src/shared/schemas.ts`
- Modify, using `liveTools(site)` in place of `site.tools`: `src/server/mcp/mcpServerFactory.ts` (`describe_tools`, tool registration), `src/server/mcp/codeModeSandbox.ts` (all four uses), `src/server/openapi/generator.ts:222`, `buildPortableExportBundle` in `src/server/export/portableExporter.ts` (filter the blueprint once on entry, so the README table and `blueprint.json` agree), and v1 invocations in `handleToolInvocation` (`src/server/routes/apiRouter.ts:219`)
- Test: `tests/site-tree.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces, in `types.ts`:

```ts
export type AgentGrowthPolicy = 'off' | 'propose' | 'auto';
export type BranchState =
  | 'unexplored' | 'pending' | 'live' | 'duplicate' | 'empty' | 'failed' | 'skipped' | 'split';
export interface SiteBranch {
  id: string;
  parentId?: string;
  pattern: string;
  depth: number;
  samples: string[];
  linkCount: number;
  state: BranchState;
  enabled: boolean;
  duplicateOf?: string;
  contentKeys?: string[];
  proposedTools?: ToolSpec[];
  sampleItems?: Record<string, unknown>[];
  grownBy?: 'user' | 'agent';
  exploredAt?: string;
  error?: string;
}
```

  - `SiteBlueprint.tree?: SiteBranch[]`, `SiteBlueprint.agentGrowth?: AgentGrowthPolicy`, `ToolSpec.branchId?: string`, `RevisionSource` adds `'growth'`, `StudioEventType` adds `'pending_growth'`. Mirror all in `schemas.ts`.
  - `src/shared/siteTree.ts` (also used by Studio): `liveTools(site: SiteBlueprint): ToolSpec[]`, `findBranch(tree: SiteBranch[], idPatternOrUrl: string): SiteBranch | undefined` for IDs and exact patterns, and `TREE_LIMITS = { depth: 3, branches: 60, explored: 25, agentPerHour: 10 }`
  - `treeBuilder.ts`: `createTree(homeUrl: string, links: PageLink[]): SiteBranch[]`, `addLinks(tree: SiteBranch[], parentId: string, links: PageLink[]): SiteBranch[]`, `resolveBranch(tree: SiteBranch[], idPatternOrUrl: string): SiteBranch | undefined` (adds URL matching; literal patterns win over placeholders), `removeBranch(site: SiteBlueprint, branchId: string): SiteBlueprint`, `contentKeys(tool: ToolSpec, data: unknown): string[]`, `isSameContent(a: string[], b: string[]): boolean`

- [ ] **Step 1: Write failing tests**
  - `never re-adds a parent, sibling or itself`: tree from home links to five `/cat/*` pages; `addLinks` from that branch with links to `/`, `/index.html`, `/cat/a`, `/cat/z` and `/about` adds only `/about`, at depth 2.
  - `stops at the depth and branch limits`: links under a depth-3 branch add nothing; 100 distinct top-level links leave `tree.length` at 60.
  - `lists action links as skipped`: `/login` becomes a branch with state `skipped`; pager links add nothing.
  - `compares lists by items`: identical keys are the same; 11 of 20 are not; `[]` with `[]` is not; a detail tool returns `[]` from `contentKeys`.
  - `hides switched-off branches`: a tool whose branch has `enabled: false` is absent from `liveTools`, from `generateOpenApiSpec(site)` paths and from the export bundle's `blueprint.json` (which also omits `tree`), and v1 invocation returns 404. `/api/sites/:slug/tools/:tool/invoke` still works.
  - `serves sites saved without a tree`: with `tree` undefined, `liveTools(site)` equals `site.tools`.
  - `removing a branch removes its descendants and their tools` and returns that branch to `unexplored`.
- [ ] **Step 2: Run** `npx.cmd vitest run tests/site-tree.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The root has pattern `patternOf(homeUrl)`, state `live`, depth 0. Tools without a `branchId` belong to the root. `contentKeys` uses each item's `url`-typed field, else its first required field, capped at 50. Keep at most 5 samples per branch.
- [ ] **Step 4: Run** the test and `npm.cmd run typecheck` in parallel. Expected: both pass.
- [ ] **Step 5: Commit** `feat(growth): add branch tree and live tool filtering`

### Task 3: Record links at discovery and save atomically

**Files:**
- Modify: `src/server/discovery/discoverSite.ts`, `src/server/store/blueprintStore.ts`
- Test: `tests/site-tree.test.ts`

**Interfaces:**
- Produces:
  - `DiscoverSiteOptions.onPage?: (page: { url: string; links: PageLink[] }) => void`, called once with the final URL after the static/headless choice
  - `discoverSite` sets `blueprint.tree = createTree(fetched.url, links)`
  - `BlueprintStore.mutateSite(idOrSlug: string, mutator: (latest: SiteBlueprint) => SiteBlueprint | null, options: SaveSiteOptions): Promise<SiteBlueprint | undefined>`: runs inside the `sites` lock, sets version to latest + 1, writes a revision; a `null` from the mutator saves nothing and returns `undefined`

- [ ] **Step 1: Write failing tests**
  - `discovery returns the first branches`: against a local fixture server, the tree has the root plus the expected patterns and discovery makes no more requests than before (count them).
  - `mutateSite keeps parallel changes`: two simultaneous calls adding different tools leave both tools and versions 2 and 3.
- [ ] **Step 2: Run** the test file. Expected: FAIL.
- [ ] **Step 3: Implement**, reusing the lock and revision code in `updateSiteToolAtomic`.
- [ ] **Step 4: Run in parallel** `npx.cmd vitest run tests/site-tree.test.ts tests/store.test.ts`, `npx.cmd vitest run tests/discovery.test.ts tests/hybrid-and-discovery.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(growth): record page links and add atomic site updates`

### Task 4: Grower service

**Files:**
- Create: `src/server/growth/siteGrower.ts`
- Test: `tests/site-growth.test.ts` with a local cyclic site

**Interfaces:**
- Consumes: Tasks 1–3, `DiscoverSiteFn`, `McpToolExecutor`, `SessionVault`, `McpNotificationHub`, `StudioEventBus`.
- Produces:

```ts
export class GrowthError extends Error { constructor(readonly statusCode: 404 | 409 | 429, message: string) }
export interface GrowResult { site: SiteBlueprint; branch: SiteBranch }
export interface SiteGrower {
  start(slug: string): Promise<SiteBlueprint>;
  grow(slug: string, branch: string, by: 'user' | 'agent'): Promise<GrowResult>;
  approve(slug: string, branchId: string): Promise<GrowResult>;
  setEnabled(slug: string, branchId: string, enabled: boolean): Promise<GrowResult>;
  remove(slug: string, branchId: string): Promise<SiteBlueprint>;
}
export function createSiteGrower(options: SiteGrowerOptions): SiteGrower;
```

  `SiteGrowerOptions`: `store`, `discoverSiteFn`, `executeToolFn`, `sessionVault?`, `notificationHub?`, `eventBus?`, `allowLocalhost?`, `pauseMs?` (default 500), `now?: () => number`.

The fixture site: `/` lists 10 items and links to `/cat/a`…`/cat/e`, `/mix/a`…`/mix/e`, `/`, `/index.html`, `/?utm_source=x`, `/cal/2026/1`, `/old`, `/blank1`, `/blank2`, `/logout`. The two blank pages have an empty body. Each category lists 6 different items linking to `/item/N` and back to `/`. Items link to their category and to `/`. `/cal/Y/M` always links to the next month. `/old` redirects to `/`. `/copy` (linked from items) shows the home list. The server counts requests per path.

- [ ] **Step 1: Write failing tests**
  - `finishes on a site full of loops`: growing and approving every growable branch until none is left ends; `/cat/{slug}`, `/item/{slug}` and `/cal/{slug}/{slug2}` each occur once; `/old` and `/copy` are `duplicate` of the root; `/logout` got 0 requests; `/` is never a child.
  - `makes no request for an explored branch`: the second `grow` adds 0 requests and returns the same branch.
  - `grows one tool per pattern`: approving `/cat/{slug}` adds `list_cat` with a required `slug`; running it with `slug: 'c'` returns category C's items.
  - `keeps user and proposed growth pending until approved`: tools are only in `proposedTools`, `liveTools` is unchanged, `pending_growth` is emitted for agents.
  - `puts auto growth live, except with a saved session`.
  - `rejects growth when it should`: 404 unknown branch; 409 for skipped branches, a pending parent, or an agent when growth is off; 429 for the 11th agent growth in an hour and the 26th explored branch.
  - `runs one growth for simultaneous requests`: two parallel `grow` calls make the requests of one.
  - `discards a result whose branch was removed meanwhile`: no tool or branch left behind.
  - `splits a pattern whose pages differ`: five `/mix/*` pages, first a list and last without one, give state `split` and five literal children.
  - `treats pages with nothing to extract as empty, not duplicates`: both blank pages.
  - `renames on approval if the name was taken meanwhile`: the approved tool gets the `_2` suffix.
- [ ] **Step 2: Run** `npx.cmd vitest run tests/site-growth.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `grow` in this order:
  1. Load the site, run `start` if it has no tree, resolve the branch. Return it unchanged unless its state is `unexplored` or `failed`. Apply the 409 and 429 checks; count agent growths from `grownBy` and `exploredAt`.
  2. Share an in-flight promise per site and branch; queue different branches of a site one after another.
  3. Discover the first and last samples, pausing between them. Pass the session's `storageState` and site headers; pass `llmConfig` only for users. Final URL resolving to another branch means `duplicate`; leaving the origin or failing to fetch means `failed`.
  4. Choose the main tool: a collection beats a detail tool, then higher `baselineSampleCount`. Keep a `search` tool only if it has a `query` param and a `urlTemplate` no existing tool uses. On a literal branch also keep the promoted JSON tool with its `fallbackToolName` remapped; on a placeholder branch drop it. Drop structured and linked-detail tools.
  5. Name tools `list_<x>`, `search_<x>`, `get_<x>`, `list_<x>_api`, where `<x>` is the last literal pattern segment as snake case, with `_2` on collision. Apply `buildPatternTemplate`, set `branchId`, and append up to 3 example values to the parameter description.
  6. Run the main tool on both samples through `executeToolFn` with `{ autoHeal: false, dryRun: true, skipCache: true }`. Both fail: `empty`. One fails: `split`. Content matches an explored branch: `duplicate`. Fill the root's `contentKeys` on first use.
  7. Save with `mutateSite` (source `growth`), returning `null` if the branch is gone or no longer growable. Store 3 `sampleItems`, add child links, then invalidate `toolResponseCache`, notify and emit.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(growth): grow branches with loop protection`

### Task 5: Protect recipes and health checks

**Files:**
- Modify: `src/server/healing/toolUrlBuilder.ts` (`hasCustomUrlOverride`), `src/server/watchdog/scheduler.ts`
- Test: `tests/site-growth.test.ts`

**Interfaces:**
- Produces: `WatchdogScheduler.checkSite(site: SiteBlueprint, options?: { full?: boolean }): Promise<HealthCheckResult>`

- [ ] **Step 1: Write failing tests**
  - `a mistyped value does not affect the site`: running `list_cat` with `slug: 'nope'` (404) and with a value whose page has different markup leaves `status`, `version` and the recipe unchanged.
  - `default values still save repairs`: changed markup on the default category does save a heal, and the healed tool keeps `branchId`.
  - `checks grown tools in rotation`: with 1 home and 12 grown tools, a scheduled round runs 11 and the next runs the remaining 2 plus 8 others and the home tool; `runCheckNow(slug)` runs 13.
  - `keeps the last failure of an unchecked tool`: a grown tool that failed keeps the site `degraded` in a round that skips it.
  - `moves on when an example page is gone`: a 404 on the default sample tries the next sample and saves it as the new default.
  - `skips switched-off branches`.
- [ ] **Step 2: Run** the test file. Expected: FAIL.
- [ ] **Step 3: Implement.** `hasCustomUrlOverride` also returns true for a tool with a `branchId`, a kind other than `search`, and a `path` or `query` param that differs from its `defaultValue`. In the watchdog, `checkSite` defaults to rotation; `runCheckNow(slug)` passes `full: true`. Keep an in-memory last result and failure kind per site and tool, dropping tools that no longer exist, and compute status from the merged set.
- [ ] **Step 4: Run in parallel** `npx.cmd vitest run tests/site-growth.test.ts`, `npx.cmd vitest run tests/v3-pillars.test.ts tests/healing.test.ts tests/healing-trust.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(growth): isolate parameter values and rotate health checks`

### Task 6: Routes and Studio client

**Files:**
- Modify: `src/server/app.ts`, `src/server/routes/apiRouter.ts`, `src/web/api/client.ts`
- Test: `tests/site-growth.test.ts`

**Interfaces:**
- Consumes: `SiteGrower`.
- Produces:

| Route | Response | Client method |
|---|---|---|
| `POST /api/sites/:slug/tree/start` | `{ site }` | `startTree(slug)` |
| `POST /api/sites/:slug/tree/:branchId/grow` | `{ site, branch }` | `growBranch(slug, branchId)` |
| `POST /api/sites/:slug/tree/:branchId/approve` | `{ site, branch }` | `approveBranch(slug, branchId)` |
| `PATCH /api/sites/:slug/tree/:branchId` with `{ enabled }` | `{ site, branch }` | `setBranchEnabled(slug, branchId, enabled)` |
| `DELETE /api/sites/:slug/tree/:branchId` | `{ site }` | `removeBranch(slug, branchId)` |

  `patchSiteSchema` and the client's patch type accept `agentGrowth`. `ApiRouterDeps` gains `grower: SiteGrower`.

- [ ] **Step 1: Write failing tests:** start, grow, approve, switch off and remove over HTTP; 404, 409 and 429 carry `{ error }`; `PATCH` saves `agentGrowth: 'auto'` and rejects `'always'` with 400; removing the root returns 409.
- [ ] **Step 2: Run** the test file. Expected: FAIL.
- [ ] **Step 3: Implement.** Create the grower once in `createApp` with `discoverSiteFn` and `executeToolFn`. Map `GrowthError.statusCode` to the response and `UnsafeUrlError` to 403.
- [ ] **Step 4: Run** the test and `npm.cmd run typecheck` in parallel. Expected: both pass.
- [ ] **Step 5: Commit** `feat(growth): expose growth routes`

### Task 7: Agent tool and live tool list

**Files:**
- Modify: `src/server/mcp/mcpServerFactory.ts`, `src/server/mcp/httpTransport.ts`, `src/server/mcp/stdioRunner.ts`, `src/server/app.ts`
- Test: `tests/mcp-protocol.test.ts`

**Interfaces:**
- Consumes: `SiteGrower`, `liveTools`.
- Produces:
  - `McpServerFactoryOptions.grower?: SiteGrower`
  - `syncSiteTools(server: McpServer, site: SiteBlueprint, options: McpServerFactoryOptions): void`: adds and removes registered tools to match `liveTools(site)`; the SDK then sends `tools/list_changed`
  - MCP tool `explore_page` with input `{ branch?: string }`

- [ ] **Step 1: Write failing tests**
  - `explore_page lists branches with no input`: each entry has `branch`, `state`, `pages` and `tools`; no request reaches the site.
  - `explore_page proposes by default`: returns `state: 'pending'`, the proposed tool names, 3 sample items and a note that the user must approve; `tools/list` is unchanged.
  - `explore_page in auto mode makes the tool callable` on the next `tools/list`.
  - `explore_page is absent when agent growth is off or no grower is given`, and present in Code Mode.
  - `a limit is a readable tool error`: `isError: true` with the `GrowthError` message.
  - `syncSiteTools follows approvals and switches`: with an in-memory client, approving adds the tool, switching off removes it, and the client receives `tools/list_changed` each time.
- [ ] **Step 2: Run** `npx.cmd vitest run tests/mcp-protocol.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Keep each server's `RegisteredTool` handles in a `WeakMap`. Declare `tools: { listChanged: true }`. In `runStdioMcp`, build a grower from `discoverSite` and the stdio executor, and every 15 s (unref'd timer, cleared on shutdown) reload the site and call `syncSiteTools`. Call it after `explore_page` too. In Code Mode only `explore_page` is synced.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcp): let agents explore pages`

### Task 8: Studio Map tab

**Files:**
- Create: `src/web/components/SiteMap.tsx`
- Modify: `src/web/App.tsx`, `src/web/components/Sidebar.tsx`, `src/web/components/ToolPlayground.tsx`, `src/web/components/CommandPalette.tsx`
- Test: `tests/ui-e2e.test.ts`

**Interfaces:**
- Consumes: Task 6 client methods, `liveTools`, `TREE_LIMITS`.
- Produces: `StudioTab` adds `'map'`; `SiteMap: React.FC<{ site: SiteBlueprint | null; onSiteUpdated(site: SiteBlueprint): void; onToast(tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string): void; onOpenDiscover(): void; onOpenTool(toolName: string): void }>`.

- [ ] **Step 1: Write failing browser tests** on the Task 4 fixture site
  - `grows and approves a branch`: open Map, Grow `/cat/{slug}`, see its sample items, Approve; the Playground shows `list_cat` under a `/cat/{slug}` heading and it runs.
  - `shows loops instead of following them`: `/copy` reads "Same as Home" and has no Grow button; skipped links are under "Skipped".
  - `offers Map this site for a site saved without a tree`.
  - `fits 390x844` with no horizontal page scroll, using the existing overflow helper.
- [ ] **Step 2: Run** `npx.cmd vitest run tests/ui-e2e.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the layout in the spec's Studio section with components from `ui.tsx`.
  - Render the tree as nested lists with buttons; selecting a branch opens details beside it, or below it on mobile.
  - Remove asks for confirmation and names how many tools go.
  - Discovery's toast adds "N branches found".
  - `pending_growth` refreshes sites and shows a warning toast.
- [ ] **Step 4: Run in parallel** the UI test and `npm.cmd run typecheck`. Expected: both pass. Then check the tab in the running app on `https://books.toscrape.com/`.
- [ ] **Step 5: Commit** `feat(studio): add Map tab`

### Task 9: Documentation and full check

**Files:**
- Create: `map/objects/blueprint/site-tree.md`, `map/processes/grow-site.md`
- Modify: `map/effects/CONTEXT.md`, `map/AGENTS.md`, `map/processes/discover-site.md`, `AGENTS.md`, `README.md`

- [ ] **Step 1: Write the cards** from `map/_templates/`, citing current `path:line`. Add a change-impact row for `src/server/growth/**`, and describe the Map tab and `explore_page` in the README.
- [ ] **Step 2: Rebuild indexes** with `python -I map/_tools/index.py map/objects/blueprint` and `python -I map/_tools/index.py map/processes`.
- [ ] **Step 3: Run in parallel** `npm.cmd test`, `npm.cmd run typecheck`, `python -I map/_tools/links.py .`. Expected: all pass, including `tests/no-comments.test.ts`.
- [ ] **Step 4: Run** `npm.cmd run build`. Expected: success.
- [ ] **Step 5: Commit** `docs: map the growing site tree`
