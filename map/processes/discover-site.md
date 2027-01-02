---
type: process
universe: live
status: verified
verified: 2027-01-02
branch: main
description: Discover a website via HTTP/Playwright, analyze DOM/structured data, probe XHR APIs, read published files, start the page tree, and save a v1 blueprint
consumes: [find-lists.md, ../objects/runtime/app-settings.md, ../objects/runtime/blueprint-store.md]
produces: [../objects/blueprint/site-blueprint.md, ../objects/blueprint/site-tree.md, ../objects/blueprint/tool-spec.md, ../objects/blueprint/field-recipe.md, ../objects/blueprint/captured-api-endpoint.md, ../objects/healing/blueprint-revision.md]
---

# discover-site

Fetches a target URL (upgrading automatically to headless Playwright + Edge for JS SPAs), analyzes DOM collections/search/detail pages and structured data, probes captured XHR JSON endpoints for direct HTTP promotion, reads the files that the site publishes, groups the links of the page into a tree, and persists a v1 `SiteBlueprint`.

## Input → Movement → Output

Input: a validated `url` (plus optional `name`, `slug`, `headers`, `allowLocalhost`, `useHeadless`) from `POST /api/sites/discover` or `unlatch discover`.
Movement: `discoverSite` fetches static HTML, detects empty SPA shells, weak collections or loading placeholders and re-fetches via Playwright + Edge when ready, runs `extractStructuredData` and `analyzeDomForTools` (including linked detail-page discovery), probes captured XHR JSON endpoints over plain HTTP, and auto-promotes the best verified GET JSON endpoint linked to the primary DOM tool via `fallbackToolName`.
Output: a saved v1 `SiteBlueprint` and initial `discovery` `BlueprintRevision` in `BlueprintStore`.

## Why this shape

Comparing static HTTP and headless passes (keeping whichever scores higher, counting only the best list of each pass) avoids keeping a browser for static HTML sites while still discovering client-rendered SPAs, and auto-promoting verified GET JSON APIs turns slow browser scrapes into fast `json_api` calls with automatic DOM fallback.

## Steps

1. Validate request and resolve `allowLocalhost` (exempting local `/lab/*` targets) in `POST /api/sites/discover` (`src/server/routes/apiRouter.ts:530-590`) or CLI `discover` (`src/cli/index.ts:299-315`).
2. Fetch initial page with SSRF/DNS-rebinding protection (`assertSafeResolvedUrl`) and streaming size/timeout caps via `fetchPage` (`src/server/discovery/fetcher.ts:605`) inside `discoverSite` (`src/server/discovery/discoverSite.ts:186`). The body is decoded in the encoding that the page names: byte-order mark, then `Content-Type`, then the page itself, else UTF-8 (`bodyDecoder`, `src/server/discovery/decodeBody.ts`).
3. If the static HTML looks like an empty SPA shell, yields weak collections or holds five or more empty loading placeholders (`hasLoadingPlaceholders`) (text is measured by `readingLength`, so a Chinese, Japanese or Korean character counts as three; `src/server/discovery/textScripts.ts`) and `detectHeadlessEnvironment().ready` (`src/server/discovery/headlessBrowser.ts:376`), re-fetch via `fetchWithHeadlessBrowser` (`src/server/discovery/headlessBrowser.ts:1361`), capturing up to 15 XHR JSON endpoints (up to 10 MB per response). The browser asks one host for at most six things at a time, so that a page with a hundred files does not slow each of them down. When the network has not gone quiet, the browser waits for scripts still in flight and for data requests that began less than 30% of the time limit ago (older data requests, images and other files do not count, since some never finish). After scrolling, it waits while five or more visible loading placeholders are still empty. The first wait ends two seconds before the time limit; the second lasts until then or for 30% of the time limit, whichever is longer. What a page draws inside web components is read too: each shadow root is copied into a `div[data-shadow-root]` of the returned HTML. What the styles of the page hide is marked `hidden` in the returned HTML, so lists leave it out; closed `<details>` and boxes that hold script data are not marked. The browser asks for pages in English.
   Discovery from the Studio, the REST API and the CLI (`compareWithBrowser`) opens the browser for a good plain page too, when one is ready. A page that is empty, weak or still loading gives way to the browser's page when that page offers a list the plain one does not, or a fuller one. Otherwise, if the browser shows at least a third, but not all, of the titles of the best plain list (`shownShare`) and offers a list of at least 80% of the shown ones, the browser page is used, and the tools of the site then open the browser on every run. Growing a site does not compare, and neither does a request that says `useHeadless: false`.
4. Extract JSON-LD, OpenGraph, meta, hydration, and feeds via `extractStructuredData` (`src/server/discovery/structuredExtractor.ts:112`), then find the lists of the page, its search form, pagination and detail tools ([find-lists.md](find-lists.md)). Lists made from links do not count when the plain page is compared with the browser's. If a model is configured and the lists are weak, or `aiAssist` asks for it, the model proposes a list (`proposeDiscoveryWithLlm`, `src/server/discovery/llmDiscovery.ts:392`), which replaces the found one only if it reads more items or names more fields (`shouldUpgradeWithLlmProposal`). A proposal that does not replace the list still names its unnamed fields (`field_2` and so on) by matching sample values (`nameFieldsFromProposal`).
5. Compute `SemanticFingerprint` per container and field (`buildSemanticFingerprint`, `src/server/discovery/fingerprint.ts:149`).
6. Probe captured GET/POST/GraphQL JSON endpoints via `probeCapturedApiDirectHttp` (`src/server/discovery/apiPromoter.ts:396`), rank candidates with `scoreCapturedApiForPromotion` and gate non-primary endpoints with `isNonPrimaryApiCandidate` (`src/server/discovery/apiPromoter.ts:212-218`), detect JSON pagination (`detectJsonPagination`, `src/server/discovery/apiPromoter.ts:904`), and auto-promote the best verified primary endpoint via `promoteCapturedApiToTool` (`src/server/discovery/apiPromoter.ts:1147`), linking `fallbackToolName` to the primary DOM collection tool.
7. Meanwhile read robots.txt, the sitemap and an API description (`readPublished`, `src/server/discovery/discoverSite.ts:271`; see [suggest-apis.md](suggest-apis.md)). With `respectRobots` on, linked item pages that robots.txt disallows are not opened (`src/server/discovery/discoverSite.ts:344`).
8. Group the links of the page into branches (`createTree`, `src/server/discovery/discoverSite.ts:600`). Only Home has tools; other branches wait for [grow-site.md](grow-site.md), which calls `discoverSite` again for each example page.
9. Persist the v1 `SiteBlueprint` and `discovery` `BlueprintRevision` via `store.saveSite` (`src/server/store/blueprintStore.ts:560`). If it replaces a stored site (same id, same slug, or `replaces`, which `unlatch mcp <slug> --slug <new> --refresh` passes for the copy it makes), tools that were Changes there stay Changes. On the command line, `discover` and `mcp --refresh` share `discoverAndSave` (`src/cli/index.ts:140-210`): a `--slug` that is already stored updates that site in place if the address, or the one it redirects to, is that site's. Otherwise the command stops and stores nothing. It also stops (`refuseOtherPage`, `src/cli/index.ts:127`) when the stored page redirects to a login page, to another host or from https to http, and when an address without `--slug` only shares its host with a stored site.
10. Updating a stored site, with or without `--slug`, goes through `mutateSite` and `refreshSite` (`src/server/growth/siteRefresh.ts:23`): the findings are laid over the latest stored site, as its next version. Settings, name, description, branches, used or dismissed suggestions and tools that were not found again stay. A tool found again is replaced, but keeps its cache time and the label Changes. Tools the user edited or added in Studio (`editedByUser`) are left alone, and Home tools they renamed or deleted (`removedTools`) are not added again. If a tool of another branch has its name, the new one gets a number. The command then prints which tools were replaced, added or not found again, and the version to roll back to.

## If you change this

- **Hits:** `src/server/discovery/discoverSite.ts`, `src/server/growth/siteRefresh.ts` (a new field on `SiteBlueprint` that discovery fills in replaces the stored one unless it is listed there), `src/server/discovery/llmDiscovery.ts`, `src/server/discovery/apiPromoter.ts`, `src/server/discovery/headlessBrowser.ts`, `tests/discovery.test.ts`, `tests/llm-discovery.test.ts`, `tests/list-discovery.test.ts`, `tests/hybrid-and-discovery.test.ts`, `tests/headless-spa.test.ts`, `tests/page-encoding.test.ts`, `tests/text-scripts.test.ts`, and the [benchmark](../../benchmark/CONTEXT.md), which grades every list tool of a page
- **Does not hit:** `src/server/healing/tier1Fallback.ts`, `src/server/healing/tier2Synthesizer.ts`, or `src/server/healing/tier3LlmHealer.ts` (healers run at execution time, not discovery). How a list is found and named is [find-lists.md](find-lists.md)

## Surfaces

| Surface | Role |
|---|---|
| `POST /api/sites/discover` (`src/server/routes/apiRouter.ts:530`) | HTTP trigger |
| `unlatch discover <url>` (`src/cli/index.ts:299`) | CLI trigger |
| `siteGrower.ts` | calls it for each explored page, with `skipLinkedDetail` and `checkUrl` |
| `DiscoverModal.tsx` (`src/web/components/DiscoverModal.tsx`) | Studio UI trigger |

## See

- Objects: [site-blueprint.md](../objects/blueprint/site-blueprint.md), [site-tree.md](../objects/blueprint/site-tree.md), [tool-spec.md](../objects/blueprint/tool-spec.md), [field-recipe.md](../objects/blueprint/field-recipe.md), [captured-api-endpoint.md](../objects/blueprint/captured-api-endpoint.md)
- Source: `src/server/discovery/discoverSite.ts`
- Site and tool names keep only `a`-`z` and digits (`asciiName`, `textScripts.ts`)
