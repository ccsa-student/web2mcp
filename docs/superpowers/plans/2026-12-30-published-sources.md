# Published Sources: Spec and Plan
Many sites already publish a list of their pages (`sitemap.xml`), a note on what robots should leave alone (`robots.txt`) and sometimes a full description of their API (`openapi.json`). With this feature unlatch reads those files when it first maps a site, in at most 15 small requests. The sitemap adds up to 20 page groups to the Map, the robots note stops agents from opening pages the owner asked robots to avoid, and each read-only API operation becomes a suggestion the user can turn into a tool with one click.

## What existing programs do
| Program | What it does | We take | We leave out, and why |
|---|---|---|---|
| ZAP spider ([robots](https://github.com/zaproxy/zap-extensions/blob/main/addOns/spider/src/main/java/org/zaproxy/addon/spider/parser/SpiderRobotstxtParser.java), [sitemap](https://github.com/zaproxy/zap-extensions/blob/main/addOns/spider/src/main/java/org/zaproxy/addon/spider/parser/SpiderSitemapXmlParser.java), [options](https://www.zaproxy.org/docs/desktop/addons/spider/options/)) | Queues every `Allow` and `Disallow` path as a page; reads `loc` from `/sitemap.xml`; its docs say it does not follow the robots rules | Reading `loc` | `Disallow` as a source of pages: right for a security scan, wrong here. Strict XML parsing: one broken tag loses the file |
| ZAP [OpenAPI add-on](https://www.zaproxy.org/docs/desktop/addons/openapi-support/) ([detection](https://github.com/zaproxy/zap-extensions/blob/main/addOns/openapi/src/main/java/org/zaproxy/zap/extension/openapi/spider/OpenApiSpider.java)) | Recognises a spec by content type and opening text, fills in values and sends every operation | Checking the content, and using the spec's own example values | Calling operations by itself, invented values, any method except GET |
| Katana [`-known-files`](https://github.com/projectdiscovery/katana#readme) ([source](https://github.com/projectdiscovery/katana/tree/main/pkg/engine/parser/files)) | Fetches both files at fixed addresses; follows sitemap indexes as further links | Fixed addresses, one level of index | The same use of `Disallow`; its lack of grouping |

Rules follow [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309.html) (robots) and the [sitemap protocol](https://www.sitemaps.org/protocol.html). All code is our own. No new dependency.

## Behaviour
**When it runs**
- On first discovery (Studio and both CLI discovery calls), on "Map this site", and when the user presses **Check published files**. Never when growing a branch.
- Order: `robots.txt`, then sitemaps, then spec addresses. One request at a time, no retries, without the site's saved headers or login. Only public content can be seen this way.
- Cost: 1 + up to 6 sitemap files + up to 8 spec addresses = **15 at most, 10 on a site that publishes nothing**.

**robots.txt**
- The group for `unlatch` applies, otherwise `*`. The longest matching rule wins and `Allow` wins ties. `*` and a final `$` work as in the RFC.
- A 4xx answer or a web page means no rules. A 5xx answer, timeout or network error means unknown: no sitemap or spec is read, and nothing is stored.
- `Disallow` paths are never added to the tree. Disallowed sitemap and spec addresses are not requested, except sitemaps named in `robots.txt` itself. The linked item page that first discovery opens by itself is skipped too.

| Who | On a page robots are asked to avoid |
|---|---|
| User, Grow | Works. The details show a note first. Where a branch has allowed examples, those are used |
| Agent, unexplored branch | 409 "The site's robots.txt asks robots not to open …"; left out of the `explore_page` list |
| Existing unexplored branch | Stays in the tree with the note |
| Existing live or pending branch | Unchanged, health checks included: the user approved it or can still decide |
| The address the user gave | Always allowed |

A branch counts as disallowed when all its examples are. Before an agent grows a branch, rules that are missing or older than 24 hours are read again (1 request), which also covers sites mapped before this feature. If that read fails, the branch is marked failed, so the agent waits an hour as with any failure.

**Sitemaps**
- Sources: same-host `Sitemap:` lines in `robots.txt`, or `/sitemap.xml` if there are none. For an index, first one file per kind of name (`products-1.xml` and `products-2.xml` are one kind), then the rest, until 6 files are read.
- Gzip is detected by its first two bytes. A broken or cut-off file still yields every complete `<loc>` before the break.
- Kept: same host (http and https count as the same), no assets, no action links, no malformed escapes, not disallowed, at most 2,000 characters. Each file gives at most 1,000 addresses, evenly spread through it.
- `groupLinks` turns them into patterns, ranked by: other-language sections last (first segment like `de` or `pt-br`, unless the home page has it too), then most addresses, then shortest path, then file order.
- New branches hang under Home at depth 1. A pattern is skipped if it exists or if its first 10 examples all belong to known branches.
- **No crowding out:** links from the home page are placed first. Sitemaps add at most 20 branches per reading and never fill the tree past 45 of 60, so 15 places stay free for links found later.

**API specs**
- Addresses, stopping at the first real spec: `/openapi.json`, `/swagger.json`, `/api/openapi.json`, `/api/swagger.json`, `/v3/api-docs`, `/v2/api-docs`, `/swagger/v1/swagger.json`, `/openapi/v1.json`.
- Real means: parses as JSON, has a `paths` object, and has `openapi` starting with `3.` or `swagger` equal to `2.0`. Status and content type prove nothing, since many sites answer every address with their home page.
- JSON only. YAML would need a dependency, and the common frameworks behind these addresses serve JSON.
- `$ref`: only `#/…` inside the file, at most 10 hops. An outside or circular reference counts as missing.
- Base address: the operation's, then the path's, then the file's `servers`, preferring one on the site's host, with variables set to their defaults. Swagger 2 uses `schemes`, `host` and `basePath`. The default is the spec's own host.
- Used: GET operations that are not deprecated, not action links, answer in JSON (or do not say), and need no header, cookie or body. Everything else is counted as "not used" and never called.
- **Another host** (such as `api.shop.example`): listed with the host shown. This is the one exception to "own host". It is needed because many sites keep their API on a sister host. Nothing is called until the user presses Add, saved headers and cookies are never sent there, and loopback or private addresses are dropped.

**From operation to tool**

Today `promoteCapturedApiToTool` requests `api.url` exactly as stored, so `{id}` would be sent as `%7Bid%7D`. It also needs a list in the answer. The code that *runs* tools already fills path and query parameters (`buildToolRequestUrl`). So the gap is in promotion, plus three places where a JSON tool with parameters would be damaged at run time.

1. The spec reader stores `url` as a pattern with the final parameter names (`/pets/{pet_id}`) and `params` as ready `ToolParam`s.
2. The user presses Add. Required parameters show an input, filled with the spec's example if it has one.
3. The pattern is filled in and called once. A list gives a `collection` tool, a single object a `detail` tool. Fields come from the real answer, as they do today.
4. The tool keeps the pattern, and the tested example becomes the default value that health checks use.

"Directly" means parameters and their types, and list or single item, come from the spec, not from guessing. The one live call proves it works.

## What the user sees
```
shop.example                         Agent growth [Propose v]
Explored 3 of 25
robots.txt · sitemap 5,994 pages · /openapi.json     [Check published files]
├─ ● Home                       list_items +2      [on]
│  ├─ ◌ product/{slug}  (980)                      [Grow]
│  └─ ◌ internal/reports        robots asked to stay out
└─ ⊘ Skipped (2)                login

Suggested APIs (12)             5 more are not used: they change data or need something we cannot send
  GET /api/products             All products                    [Add as tool]
  GET /api/products/{id}        One product     id [ 42 ]       [Add as tool]
  GET /v1/stock                 on api.shop.example             [Add as tool]
  GET /api/reviews              ✓ fetch_reviews_api             [Open]
```

## Data changes
In `src/shared/types.ts`, with matching optional entries in `capturedApiEndpointSchema` and `siteBlueprintSchema`:

```ts
export type ApiSource = 'published' | 'recorded' | 'script';
export interface RobotsRule { allow: boolean; path: string }
export interface PublishedSources {
  robotsReadAt: string;
  rules: RobotsRule[];
  readAt?: string;
  sitemapPages?: number;
  specUrl?: string;
  unusedApis?: number;
}
```

- `SiteBlueprint.published?: PublishedSources`.
- `CapturedApiEndpoint` gains three optional fields, **shared with features 2 and 3**:
  - `source?: ApiSource`: absent means seen during discovery. Any entry with a source is a suggestion.
  - `params?: ToolParam[]`: only `in: 'path' | 'query'`. Each `{name}` in `url` has a `path` entry of that name. `defaultValue` is the example and is set only on required parameters, because defaults are sent with every call.
  - `description?: string`: at most 200 characters, single spaces.
- A suggestion that was never called has `statusCode: 0` and `contentType: 'application/json'`. `itemsJsonPath: '$'` means "the whole answer": an array is a list, an object a single item.
- An entry's identity is `method` + `url` (feature 2 adds the operation name for GraphQL). A site keeps at most 40 entries per source.

## Limits
| What | Limit |
|---|---|
| Requests / total time / each request | 15 / 20 s / 5 s |
| robots.txt | 500 KiB, first 1,000 rules |
| Sitemap | 6 files; 5 MB read (the rest is ignored), skipped if over 50 MB unzipped; 1,000 addresses each |
| Branches from sitemaps | 20 per reading, up to 45 in the tree |
| Spec | 5 MB (larger is ignored), 40 APIs with the fewest required parameters first, 20 parameters each |

## Safety
- Every request uses the existing private-address and redirect checks. A sitemap or spec that lands on another host is ignored.
- Specs and sitemaps are never followed for code, outside references or stylesheets.
- Agents have no route to this: `explore_page` cannot start a reading or approve an API. Suggestions are left out of the MCP `spec` resource and of exports.
- An agent cannot leave the pattern: a path value of `.` or `..` is refused, because the address standard resolves even their encoded forms.
- Spec descriptions reach agents as tool descriptions. The user sees the text before pressing Add.
- **Existing leak fixed on the way:** the `from-api` route sends saved headers to whatever host the API is on, because it does not pass `siteOrigin`.

## Approaches considered
| Approach | Trade-off |
|---|---|
| **Read once at mapping, patterns into the tree, operations as suggestions (chosen)** | Few requests, works with the existing promotion |
| Add every sitemap page as a page to explore | Floods the tree; 60 places vanish on any shop |
| Turn a whole spec into tools straight away | No clicks, but dozens of unwanted tools and no approval |

## Left out
YAML specs, a field to type a spec address, `llms.txt`, RSS or text sitemaps, `Crawl-delay`, header parameters, a parameter that takes several values, a pattern for posts at the top level (`/{slug}` would swallow `/about` and every later page), and true page counts for large sitemaps (counts come from the sample).

## Calls made
- `isDisallowed` lives in `src/shared` so the Map can show the note without a request.
- Stored `Disallow` rules do not block a tool the user added from a spec: approval outranks them, as for live branches. APIs the page itself calls keep being tested during discovery as today, since many sites disallow `/api/`.
- Tools with required parameters never save repairs made with other values and never move to a rediscovered address, the rule grown tools already follow. Single-item JSON tools are not repaired, because the JSON repair only understands lists.
- A new reading replaces published suggestions that are not in use as tools. If no spec is found this time, the old ones stay.

## Open for the user
1. APIs on another host can be added after seeing the host. Default: yes.
2. A user's own Grow works on a page robots are asked to avoid, with a note. Default: yes.
3. Reading published files happens by itself on first mapping. Default: yes.

---

# Implementation plan
**Constraints:** no comments in `src/**`, `tests/**`, `scripts/**`; no new dependency; PowerShell 5.1 (`npx.cmd`, `;`); tests use local servers only; run `npm.cmd run build` before `mcp-protocol`, `packaging-and-cli`, `pillar3-ux`, `qol-and-codemode` or `ui-e2e`. `tests/pillar3-ux.test.ts` "exports standalone portable MCP package…" already fails in this worktree. Code moves while earlier work lands: find places by name, not line.

## Review focus
1. A site that answers every address with its home page (status 200): no rules, no branches, no APIs. (Tasks 1, 2)
2. A `Disallow` rule with many `*` against a long address: answers at once. (Task 1)
3. A 50,000-address sitemap cut off mid-file on a site whose home page already gave 44 branches: one branch added. (Task 1)
4. An agent calling `get_pets_api` with an unknown ID: an error for that call only; site status, recipe and address unchanged. (Task 2)
5. A saved `Cookie` header and an API on another host: the header is not sent when adding or running it. (Task 2)

## Task 1: robots.txt and sitemaps
**Files**
- Create: `src/shared/robots.ts`, `src/server/discovery/publishedSources.ts`, `tests/published-sources.test.ts`
- Modify: `src/shared/{types,schemas,siteTree}.ts`; `src/server/discovery/{fetcher,discoverSite}.ts`; `src/server/growth/{linkPatterns,treeBuilder,siteGrower}.ts`; `src/server/mcp/{explorePage,mcpServerFactory}.ts`; `src/server/export/portableExporter.ts`; `src/server/routes/apiRouter.ts`; `src/cli/index.ts`; `src/web/api/client.ts`; `tests/helpers/cyclicSite.ts` (`Reply.html?: string | Buffer`)

**Interfaces**
- `robots.ts`: `isDisallowed(rules: RobotsRule[] | undefined, url: string): boolean`. Compares path plus query, with `%xx` in upper case on both sides. Match a rule by splitting it at `*` and finding the parts in order with `indexOf`; do not build a regular expression from site text. An empty path matches nothing.
- `siteTree.ts`: `TREE_LIMITS` gains `sitemapBranches: 20, sitemapFill: 45`.
- `fetcher.ts`: `fetchBytes(url: string, options: Pick<FetchOptions, 'timeoutMs' | 'allowLocalhost' | 'fetchImpl' | 'lookupImpl'> & { maxBytes: number }): Promise<{ url: string; statusCode: number; bytes: Buffer; truncated: boolean }>`. Uses `fetchFollowingSafeRedirects`, stops reading at `maxBytes`, one try, throws on network errors.
- `linkPatterns.ts`: `pageAddress(href: string, base: string | URL, origin: string): string | undefined`, taken out of `collectPageLinks`, which now uses it.
- `treeBuilder.ts`: `addSitemapPages(tree: SiteBranch[], urls: string[]): SiteBranch[]`. Group and rank first, then check known patterns until the limit, so cost stays low.
- `publishedSources.ts`:
  - `type ReadOptions = Pick<FetchOptions, 'timeoutMs' | 'allowLocalhost' | 'fetchImpl' | 'lookupImpl'>`; `timeoutMs` is capped at 5,000
  - `parseRobots(text: string): { rules: RobotsRule[]; sitemaps: string[] }`
  - `parseSitemap(bytes: Buffer): { isIndex: boolean; urls: string[] }`. Read bare `<loc>` with a pattern, allow CDATA, decode `&amp;`; `<image:loc>` is not a page. Unzip with `gunzipSync(bytes, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: 50 MB })`, which accepts a cut-off file.
  - `readRobots(origin: string, options: ReadOptions): Promise<{ rules: RobotsRule[]; sitemaps: string[] } | undefined>`; `undefined` means unreachable
  - `interface PublishedFindings { rules: RobotsRule[]; pages: string[] }`
  - `readPublished(origin: string, options: ReadOptions): Promise<PublishedFindings | undefined>`; never throws
  - `addPublished(site: SiteBlueprint, findings: PublishedFindings, readAt: string): SiteBlueprint`; pure
- `DiscoverSiteOptions.readPublished?: boolean`, default off, set by `POST /sites/discover` and both CLI discovery calls. Start the reading once the final page is known and await it before the linked item page is opened.
- `SiteGrower.readPublished(slug: string): Promise<SiteBlueprint>`: without a tree it is `start`; otherwise it reads in the site's queue and saves with `change`. Unreachable robots is `GrowthError(409, 'robots.txt could not be read, so nothing else was tried')`. `mapHome` reads after the home page succeeded and saves both at once.
- `examplesOf` prefers allowed examples. `needsExploring` refuses agents on a disallowed growable branch. `exploreAndSave` refreshes rules older than 24 h for agents, then checks again.
- `POST /api/sites/:slug/published` through `growthHandler`, answering `{ site }`; client `readPublished(slug: string): Promise<SiteBlueprint>`.
- MCP `spec` resource and `buildPortableExportBundle`: `published: undefined`.

- [ ] **Step 1: failing tests** in `tests/published-sources.test.ts`, using `startCyclicSite` and its `overrides`
  - `follows robots rules`: table test. `Disallow: /a` blocks `/a/b`; adding `Allow: /a/b` frees `/a/b`; equal length: allow wins; `/*.pdf$` blocks `/x.pdf` but not `/x.pdf?v=1`; an `unlatch` group replaces `*`; two `user-agent` lines share a group; an empty `Disallow:` blocks nothing.
  - `matches a rule full of stars quickly`: `'/' + '*a'.repeat(50) + 'b'` against 2,000 `a`s in under 100 ms.
  - `reads broken, zipped and nested sitemaps`: a file cut inside a tag yields the complete addresses; a gzip file cut in half yields some; an index with `products-1`, `products-2` and `pages-1` reads one of each kind first; with 20 children exactly 6 sitemap requests happen; `<image:loc>` is ignored.
  - `turns thousands of addresses into a few branches`: 5,000 `/product/x…` and 300 `/blog/x…` give `/product/{slug}` then `/blog/{slug}`, depth 1, parent Home, at most 10 samples each.
  - `leaves room for links`: 100 patterns onto a 44-branch tree add 1; onto a new tree add 20; onto a full tree add 0; `/de/shop/{slug}` ranks after a smaller `/shop/{slug}`.
  - `drops addresses it must not use`: other host, `/logout`, `.pdf`, malformed escape and disallowed ones are absent; an `http://` address on an https site is kept as https.
  - `takes a home page answer for nothing`: every unknown address returns the home HTML with 200; rules `[]`, no branches added.
  - `stops when robots.txt is unreachable`: 503 gives `undefined` and exactly 1 request; 404 gives rules `[]` and goes on.
  - `sends no saved headers`: a site with a `Cookie` header; no published-file request carries it.
- [ ] **Step 2: failing tests** in `tests/site-growth.test.ts` and `tests/mcp-protocol.test.ts`. Give the shared `home` fixtures `published: { robotsReadAt, rules: [] }` at the test clock so existing request counts hold; where a test expects exactly `{ '/': 1 }` while mapping, check only that `/` was requested once.
  - `keeps agents off disallowed pages`: rule `/cat/`; agent grow is rejected with 409 and no request, user grow reaches `pending`, and the `explore_page` list lacks `/cat/{slug}`.
  - `uses the allowed examples of a mixed branch`: rule `/cat/a`; `/cat/a` is not requested, even for the user.
  - `leaves live branches alone`: approve `/cat/{slug}`, then add the rule; the tool still runs and is still live.
  - `refreshes old rules for agents`: rules 25 h old cause one `/robots.txt` request; with 503 the branch becomes `failed` and its page is not requested.
  - `reads published files on request`: the route adds sitemap branches and sets `published.sitemapPages`; robots 503 gives 409.
- [ ] **Step 3: run** `npx.cmd vitest run tests/published-sources.test.ts tests/site-growth.test.ts`. Expected: new tests FAIL.
- [ ] **Step 4: implement**, then run the same command plus `npm.cmd run build ; npx.cmd vitest run tests/mcp-protocol.test.ts tests/site-tree.test.ts tests/no-comments.test.ts` and `npm.cmd run typecheck`. Expected: all pass.
- [ ] **Step 5: commit** `feat(discovery): read robots.txt and sitemaps`

## Task 2: API specs and tools with parameters
**Files**
- Create: `src/server/discovery/apiSpec.ts`, `tests/api-spec.test.ts`
- Modify: `src/server/discovery/{publishedSources,apiPromoter}.ts`; `src/server/healing/{toolUrlBuilder,jsonApiExecutor,healingEngine,healOrchestrator,contractValidator}.ts`; `src/server/export/portableExporter.ts`; `src/server/mcp/mcpServerFactory.ts`; `src/server/routes/apiRouter.ts`; `src/shared/{types,schemas}.ts`; `src/web/api/client.ts`

**Interfaces**
- `parseApiSpec(doc: unknown, specUrl: string, origin: string): { apis: CapturedApiEndpoint[]; unused: number } | undefined`; `undefined` means not a spec. `PublishedFindings` gains `spec?: { url: string; apis: CapturedApiEndpoint[]; unused: number }`, and `addPublished` merges it.
  - Never pass a pattern through `new URL().href`, which encodes the braces. Join strings, and check a filled-in copy with `URL.canParse`.
  - Names: `toSnakeCaseIdentifier` (export it), `_2` on a clash; rename the placeholder in `url` to match. For query parameters keep the original in `queryParamName` and list the originals in `queryParams`.
  - Types: `integer` and `number` become `number`; `boolean` stays; the rest is `string`. Take the first non-null of a type list or `anyOf`. Skip an optional object parameter; a required one makes the operation unused, as does a placeholder that is not declared.
  - Example for a required parameter, first scalar found in: `example`, `examples`, schema `example`, `examples`, `default`, `enum`; Swagger 2 also `x-example`. Up to 10 `enum` values go into the parameter's description.
  - `itemsJsonPath`: `'$'` when the 2xx schema is an array or an object without a list of objects, or when the path ends in a placeholder and that list is not under a name in `PREFERRED_COLLECTION_KEYS` (export it). Otherwise leave it out, and the live answer decides as today. No schema and a final placeholder: `'$'`.
- `buildToolRequestUrl(tool: Pick<ToolSpec, 'urlTemplate' | 'params'>, params?)`: a path value of `.` or `..` throws `UnsafeUrlError`. Same rule in the exported server's copy.
- `isPatternTool(tool: ToolSpec): boolean` in `toolUrlBuilder.ts`: has a `branchId`, or is a `json_api` tool with a required parameter. Use it in place of the `tool.branchId` test in `hasCustomUrlOverride`, `describeProposal` and `handleToolInvocation`.
- `promoteCapturedApiToTool`:
  - With `api.params`, probe the filled-in address but keep the pattern in `updatedApi.url` and `urlTemplate`. A required parameter without a value throws `ApiPromotionError('Give an example value for: pet_id', 0, api)`.
  - `DirectHttpProbeResult.single?: true` when `api.source` is set, `itemsJsonPath` is `'$'` and the answer is an object. The tool is then `kind: 'detail'`, named `get_<entity>_api`, without `query`, `limit`, `offset` or `maxPages`, and only its first field is required.
  - `api.params` replace the guessed query parameters in `buildPromotedToolParams`. Placeholders are ignored when naming. `api.description` leads the tool description.
- `executeJsonApiTool`: no endpoint rediscovery when any parameter is required; no healing for `detail`. `executeToolInternal`: looking an item up by `query` applies only to tools that are not `json_api`.
- `applyClientFilters`, here and in the exporter: `query`, `q`, `search`, `limit` and `offset` declared `in: 'query'` on a tool that is not `kind: 'search'` are left to the server, otherwise a numeric `offset` is applied twice.
- `POST /sites/:slug/tools/from-api` body gains `method?: string` and `params?: Record<string, string | number | boolean>`. Find and replace the entry by `apiUrl` and, if given, `method`. Values override `defaultValue` of parameters of that name; unknown names are ignored. Pass `siteOrigin: site.origin`. `PromoteCapturedApiPayload` gains the same two fields.
- MCP `spec` resource and exports: leave out `capturedApis` entries that have a `source`.

- [ ] **Step 1: failing tests** in `tests/api-spec.test.ts`
  - `tells a spec from a page`: HTML, `{}`, `{"openapi":"3.0.0"}` and a JSON list give `undefined`; OpenAPI 3.0, 3.1 and Swagger 2 samples do not.
  - `reads operations the spec way`: `/pets/{petId}` with `$ref` parameters becomes `https://x.test/v1/pets/{pet_id}` with one `path` parameter, type `number`, `defaultValue` 7; an optional `status` has `queryParamName: 'status'` and no default; the Swagger 2 twin gives the same result.
  - `uses only safe reads`: of GET, POST, DELETE, deprecated GET, `GET /user/logout`, GET with a required header and GET returning only `image/png`, one is used and `unused` is 6.
  - `survives circular and outside references`: finishes, and the operation is unused or lacks that optional parameter.
  - `handles base addresses`: relative `/v2`, a variable with a default, http on an https site (kept as the site's address), another public host (kept as is), `http://127.0.0.1` and `http://10.0.0.1` (dropped).
  - `keeps the 40 simplest`: 60 GETs give 40 and `unused` 20, those without required parameters first.
  - `finds a spec behind a catch-all site`: the first four addresses return HTML with 200, `/v3/api-docs` a spec; later addresses are not requested, and no API operation is requested.
  - `replaces unused suggestions on a new reading`: used ones and entries without `source` stay.
- [ ] **Step 2: failing tests** through a real app and a fixture API (`/api/pets?offset&limit`, `/api/pets/1..3`, 404 otherwise)
  - `adds a list and a single item as tools`: kinds `collection` and `detail`; the MCP input schema requires `pet_id`; calling with 2 returns pet 2.
  - `asks for a missing example`: 422 naming `pet_id`; sending `params: { pet_id: 1 }` gives 201.
  - `does not damage a tool called with an unknown ID`: `ok: false`; site version, status and `urlTemplate` unchanged; the default ID returning 404 marks the site degraded but keeps `urlTemplate`.
  - `applies offset once`: `offset: 1, limit: 1` returns the second pet.
  - `keeps a call inside its pattern`: `pet_id: '..'` is refused without a request.
  - `sends no saved headers to another host`: with `fetchImpl` and `lookupImpl` stubs, neither adding nor running sends `cookie`.
  - `shows agents no suggestions`: MCP `spec` and the export contain no entry with a `source`.
- [ ] **Step 3: run** `npx.cmd vitest run tests/api-spec.test.ts`. Expected: FAIL.
- [ ] **Step 4: implement**, then `npm.cmd run build ; npm.cmd test` and `npm.cmd run typecheck`. Expected: only the known pillar3-ux failure remains.
- [ ] **Step 5: commit** `feat(discovery): suggest tools from published API specs`

## Task 3: Studio
**Files**
- Create: `src/shared/capturedApis.ts`, `src/web/components/SuggestedApis.tsx`
- Modify: `src/web/components/SiteMap.tsx` (from Task 8 of the growing tree plan), `src/web/components/BlueprintInspector.tsx`, `src/web/App.tsx`
- Test: `tests/ui-e2e.test.ts`

**Interfaces**
- `findApiTool(site: SiteBlueprint, api: CapturedApiEndpoint): ToolSpec | undefined`, moved from `isEndpointPromoted` in `BlueprintInspector`, which now uses it and lists only entries without a `source`.
- `SuggestedApis: React.FC<{ site: SiteBlueprint; onSiteUpdated(site: SiteBlueprint): void; onToast(tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string): void; onOpenTool(toolName: string): void }>`, drawn below the tree and hidden when there is nothing to show. It lists **every** entry with a `source`, so features 2 and 3 only store entries:
  - badge per source: Published, Recorded, Found in scripts
  - method, path, host if it differs from the site's, description, one labelled input per required parameter
  - **Add as tool**, or the tool's name with **Open** once added; errors appear in the row and keep the typed values
  - a note when `isDisallowed` is true: "The site asks robots not to use this address"
  - the first 10, then "Show all"
- `SiteMap`: summary line, **Check published files** button with a busy state, and the robots note on disallowed branches. The discovery toast adds "N APIs suggested" when N > 0.

- [ ] **Step 1: failing browser tests** on the fixture site with robots, sitemap and spec overrides
  - `suggests published APIs`: press Check published files, see `/product/{slug}` and two APIs, add the one with an ID typed in, Open runs it in the Playground.
  - `explains a failed test`: an unknown ID shows the error in its row and keeps the input.
  - `marks pages robots should avoid`: the note shows and Grow still works.
  - `fits 390x844` with an API path of 120 characters, using the existing overflow helper.
- [ ] **Step 2: run** `npm.cmd run build ; npx.cmd vitest run tests/ui-e2e.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: implement** with components from `ui.tsx`, then rerun it with `npm.cmd run typecheck` and `npx.cmd vitest run tests/no-comments.test.ts`. Expected: all pass.
- [ ] **Step 4: commit** `feat(studio): show published pages and suggested APIs`

Documentation (README, map cards) belongs to the documentation task that follows all three features.
