---
type: process
universe: live
status: verified
verified: 2026-12-31
branch: main
description: Discover a website via HTTP/Playwright, analyze DOM/structured data, probe XHR APIs, read published files, start the page tree, and save a v1 blueprint
consumes: [../objects/runtime/app-settings.md, ../objects/runtime/blueprint-store.md]
produces: [../objects/blueprint/site-blueprint.md, ../objects/blueprint/site-tree.md, ../objects/blueprint/tool-spec.md, ../objects/blueprint/field-recipe.md, ../objects/blueprint/captured-api-endpoint.md, ../objects/healing/blueprint-revision.md]
---

# discover-site

Fetches a target URL (upgrading automatically to headless Playwright + Edge for JS SPAs), analyzes DOM collections/search/detail pages and structured data, probes captured XHR JSON endpoints for direct HTTP promotion, reads the files that the site publishes, groups the links of the page into a tree, and persists a v1 `SiteBlueprint`.

## Input → Movement → Output

Input: a validated `url` (plus optional `name`, `slug`, `headers`, `allowLocalhost`, `useHeadless`) from `POST /api/sites/discover` or `web2mcp discover`.
Movement: `discoverSite` fetches static HTML, detects empty SPA shells, weak collections or loading placeholders and re-fetches via Playwright + Edge when ready, runs `extractStructuredData` and `analyzeDomForTools` (including linked detail-page discovery), probes captured XHR JSON endpoints over plain HTTP, and auto-promotes the best verified GET JSON endpoint linked to the primary DOM tool via `fallbackToolName`.
Output: a saved v1 `SiteBlueprint` and initial `discovery` `BlueprintRevision` in `BlueprintStore`.

## Why this shape

Comparing static HTTP and headless passes (keeping whichever scores higher, counting only the best list of each pass) avoids keeping a browser for static HTML sites while still discovering client-rendered SPAs, and auto-promoting verified GET JSON APIs turns slow browser scrapes into fast `json_api` calls with automatic DOM fallback.

## Steps

1. Validate request and resolve `allowLocalhost` (exempting local `/lab/*` targets) in `POST /api/sites/discover` (`src/server/routes/apiRouter.ts:495-555`) or CLI `discover` (`src/cli/index.ts:190-226`).
2. Fetch initial page with SSRF/DNS-rebinding protection (`assertSafeResolvedUrl`) and streaming size/timeout caps via `fetchPage` (`src/server/discovery/fetcher.ts:602`) inside `discoverSite` (`src/server/discovery/discoverSite.ts:179`).
3. If the static HTML looks like an empty SPA shell, yields weak collections or holds five or more empty loading placeholders (`hasLoadingPlaceholders`) and `detectHeadlessEnvironment().ready` (`src/server/discovery/headlessBrowser.ts:350`), re-fetch via `fetchWithHeadlessBrowser` (`src/server/discovery/headlessBrowser.ts:1217`), capturing up to 15 XHR JSON endpoints (up to 10 MB per response). The browser asks one host for at most six things at a time, so that a page with a hundred files does not slow each of them down. When the network has not gone quiet, the browser waits for scripts still in flight and for data requests that began less than 30% of the time limit ago (older data requests, images and other files do not count, since some never finish). After scrolling, it waits while five or more visible loading placeholders are still empty. The first wait ends two seconds before the time limit; the second lasts until then or for 30% of the time limit, whichever is longer. What a page draws inside web components is read too: each shadow root is copied into a `div[data-shadow-root]` of the returned HTML. What the styles of the page hide is marked `hidden` in the returned HTML, so lists leave it out; closed `<details>` and boxes that hold script data are not marked. The browser asks for pages in English.
   Discovery from the Studio, the REST API and the CLI (`compareWithBrowser`) opens the browser for a good plain page too, when one is ready. A page that is empty, weak or still loading gives way to the browser's page when that page offers a list the plain one does not, or a fuller one. Otherwise, if the browser shows at least a third, but not all, of the titles of the best plain list (`shownShare`) and offers a list of at least 80% of the shown ones, the browser page is used, and the tools of the site then open the browser on every run. Growing a site does not compare, and neither does a request that says `useHeadless: false`.
4. Extract JSON-LD, OpenGraph, meta, hydration, and feeds via `extractStructuredData` (`src/server/discovery/structuredExtractor.ts:42`), and detect repeating collections (`domCollectionDetector.ts` / `domFieldExtractor.ts` / `domTextUtils.ts`), search forms, pagination (`detectPaginationSelector`, `src/server/discovery/domAnalyzer.ts:30`), and detail tools via `analyzeDomForTools` (`src/server/discovery/domAnalyzer.ts:449`). A page gets one list tool for its best list and up to three more (`list_<entity>_2` and so on, described as "Another list on …") for other lists of five or more items that are not parts of an already listed item. Two lists are made from links: `list_linked_entries` when every item of the best list holds two or more class-named links that each lead to a page of their own on the site, and `list_headlines` when the linked headings of the page are spread over differently built blocks, so that they outnumber every listed list and none holds 80% of them. `list_headlines_on_site` holds only the linked headings that lead to other pages of the same site; it is offered when five or more stay, five or more lead elsewhere, and every listed list either mixes the two or holds less than 80% of those that stay. When every linked heading sits in an `article` or `li` that holds no other story, the two heading lists take those boxes as their items (`inItsBox`), so that they also return what each box says about its story, such as a category or a summary. None of the three counts when the plain page is compared with the browser page. A part of a list item is named by what the page calls it (its class, id and `data-` names), not by the words of its tooltip or script bindings. A part that says the same for every item is left out, unless the link of the item names it as its description (`aria-describedby`) or it is a status word such as "Free" or "In stock". Each offered list then gains up to three values the page shows beside its items (`withNearbyFields`, `src/server/discovery/nearbyFields.ts`): the heading above a group (`section`), a date around it, and a text after it. A value is kept only if nine of ten items have it and it is not the same for all of them. When no field is a date, a date that nine of ten items name in a short line becomes a field of its own. Rows that the page wraps whole in a link count as rows of their list (`addLinkWrapped`).
5. Compute `SemanticFingerprint` per container and field (`buildSemanticFingerprint`, `src/server/discovery/fingerprint.ts:131`).
6. Probe captured GET/POST/GraphQL JSON endpoints via `probeCapturedApiDirectHttp` (`src/server/discovery/apiPromoter.ts:395`), rank candidates with `scoreCapturedApiForPromotion` and gate non-primary endpoints with `isNonPrimaryApiCandidate` (`src/server/discovery/apiPromoter.ts:211-217`), detect JSON pagination (`detectJsonPagination`, `src/server/discovery/apiPromoter.ts:908`), and auto-promote the best verified primary endpoint via `promoteCapturedApiToTool` (`src/server/discovery/apiPromoter.ts:1146`), linking `fallbackToolName` to the primary DOM collection tool.
7. Meanwhile read robots.txt, the sitemap and an API description (`readPublished`, `src/server/discovery/discoverSite.ts:264`; see [suggest-apis.md](suggest-apis.md)). With `respectRobots` on, linked item pages that robots.txt disallows are not opened (`src/server/discovery/discoverSite.ts:334`).
8. Group the links of the page into branches (`createTree`, `src/server/discovery/discoverSite.ts:526`). Only Home has tools; other branches wait for [grow-site.md](grow-site.md), which calls `discoverSite` again for each example page.
9. Persist the v1 `SiteBlueprint` and `discovery` `BlueprintRevision` via `store.saveSite` (`src/server/store/blueprintStore.ts:516`).

## If you change this

- **Hits:** `src/server/discovery/discoverSite.ts`, `src/server/discovery/domAnalyzer.ts`, `src/server/discovery/apiPromoter.ts`, `src/server/discovery/headlessBrowser.ts`, `tests/discovery.test.ts`, `tests/list-discovery.test.ts`, `tests/hybrid-and-discovery.test.ts`, `tests/headless-spa.test.ts`, and the benchmark (`scripts/benchmark.ts`), which grades every list tool of a page
- **Does not hit:** `src/server/healing/tier1Fallback.ts`, `src/server/healing/tier2Synthesizer.ts`, or `src/server/healing/tier3LlmHealer.ts` (healers run at execution time, not discovery)

## Surfaces

| Surface | Role |
|---|---|
| `POST /api/sites/discover` (`src/server/routes/apiRouter.ts:495`) | HTTP trigger |
| `web2mcp discover <url>` (`src/cli/index.ts:190`) | CLI trigger |
| `siteGrower.ts` | calls it for each explored page, with `skipLinkedDetail` and `checkUrl` |
| `DiscoverModal.tsx` (`src/web/components/DiscoverModal.tsx`) | Studio UI trigger |

## See

- Objects: [site-blueprint.md](../objects/blueprint/site-blueprint.md), [site-tree.md](../objects/blueprint/site-tree.md), [tool-spec.md](../objects/blueprint/tool-spec.md), [field-recipe.md](../objects/blueprint/field-recipe.md), [captured-api-endpoint.md](../objects/blueprint/captured-api-endpoint.md)
- Source: `src/server/discovery/discoverSite.ts`
