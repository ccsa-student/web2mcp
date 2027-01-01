---
type: process
universe: live
status: verified
verified: 2027-01-01
branch: main
description: Discover a website via HTTP/Playwright, analyze DOM/structured data, probe XHR APIs, read published files, start the page tree, and save a v1 blueprint
consumes: [../objects/runtime/app-settings.md, ../objects/runtime/blueprint-store.md]
produces: [../objects/blueprint/site-blueprint.md, ../objects/blueprint/site-tree.md, ../objects/blueprint/tool-spec.md, ../objects/blueprint/field-recipe.md, ../objects/blueprint/captured-api-endpoint.md, ../objects/healing/blueprint-revision.md]
---

# discover-site

Fetches a target URL (upgrading automatically to headless Playwright + Edge for JS SPAs), analyzes DOM collections/search/detail pages and structured data, probes captured XHR JSON endpoints for direct HTTP promotion, reads the files that the site publishes, groups the links of the page into a tree, and persists a v1 `SiteBlueprint`.

## Input → Movement → Output

Input: a validated `url` (plus optional `name`, `slug`, `headers`, `allowLocalhost`, `useHeadless`) from `POST /api/sites/discover` or `web2mcp discover`.
Movement: `discoverSite` fetches static HTML, detects empty SPA shells or weak collections and re-fetches via Playwright + Edge when ready, runs `extractStructuredData` and `analyzeDomForTools` (including linked detail-page discovery), probes captured XHR JSON endpoints over plain HTTP, and auto-promotes the best verified GET JSON endpoint linked to the primary DOM tool via `fallbackToolName`.
Output: a saved v1 `SiteBlueprint` and initial `discovery` `BlueprintRevision` in `BlueprintStore`.

## Why this shape

Comparing static HTTP and headless passes (keeping whichever scores higher) avoids launching Chromium on static HTML sites while still discovering client-rendered SPAs, and auto-promoting verified GET JSON APIs turns slow browser scrapes into fast `json_api` calls with automatic DOM fallback.

## Steps

1. Validate request and resolve `allowLocalhost` (exempting local `/lab/*` targets) in `POST /api/sites/discover` (`src/server/routes/apiRouter.ts:526-585`) or CLI `discover` (`src/cli/index.ts:291-307`).
2. Fetch initial page with SSRF/DNS-rebinding protection (`assertSafeResolvedUrl`) and streaming size/timeout caps via `fetchPage` (`src/server/discovery/fetcher.ts:602`) inside `discoverSite` (`src/server/discovery/discoverSite.ts:170`).
3. If the static HTML looks like an empty SPA shell or yields weak collections and `detectHeadlessEnvironment().ready` (`src/server/discovery/headlessBrowser.ts:374`), re-fetch via `fetchWithHeadlessBrowser` (`src/server/discovery/headlessBrowser.ts:1291`), capturing up to 15 XHR JSON endpoints (up to 10 MB per response).
4. Extract JSON-LD, OpenGraph, meta, hydration, and feeds via `extractStructuredData` (`src/server/discovery/structuredExtractor.ts:42`), and detect repeating collections (`domCollectionDetector.ts` / `domFieldExtractor.ts` / `domTextUtils.ts`), search forms, pagination (`detectPaginationSelector`, `src/server/discovery/domAnalyzer.ts:28`), and detail tools via `analyzeDomForTools` (`src/server/discovery/domAnalyzer.ts:274`).
5. Compute `SemanticFingerprint` per container and field (`buildSemanticFingerprint`, `src/server/discovery/fingerprint.ts:125`).
6. Probe captured GET/POST/GraphQL JSON endpoints via `probeCapturedApiDirectHttp` (`src/server/discovery/apiPromoter.ts:395`), rank candidates with `scoreCapturedApiForPromotion` and gate non-primary endpoints with `isNonPrimaryApiCandidate` (`src/server/discovery/apiPromoter.ts:211-217`), detect JSON pagination (`detectJsonPagination`, `src/server/discovery/apiPromoter.ts:908`), and auto-promote the best verified primary endpoint via `promoteCapturedApiToTool` (`src/server/discovery/apiPromoter.ts:1146`), linking `fallbackToolName` to the primary DOM collection tool.
7. Meanwhile read robots.txt, the sitemap and an API description (`readPublished`, `src/server/discovery/discoverSite.ts:248`; see [suggest-apis.md](suggest-apis.md)). With `respectRobots` on, linked item pages that robots.txt disallows are not opened (`src/server/discovery/discoverSite.ts:319`).
8. Group the links of the page into branches (`createTree`, `src/server/discovery/discoverSite.ts:570`). Only Home has tools; other branches wait for [grow-site.md](grow-site.md), which calls `discoverSite` again for each example page.
9. Persist the v1 `SiteBlueprint` and `discovery` `BlueprintRevision` via `store.saveSite` (`src/server/store/blueprintStore.ts:539`). If it replaces a stored site (same id, same slug, or `replaces`, which `web2mcp mcp <slug> --slug <new> --refresh` passes for the copy it makes), tools that were Changes there stay Changes. On the command line, `discover` and `mcp --refresh` share `discoverAndSave` (`src/cli/index.ts:133-202`): a `--slug` that is already stored updates that site in place if the address, or the one it redirects to, is that site's. Otherwise the command stops and stores nothing. It also stops (`refuseOtherPage`, `src/cli/index.ts:120`) when the stored page redirects to a login page, to another host or from https to http, and when an address without `--slug` only shares its host with a stored site.
10. Updating a stored site, with or without `--slug`, goes through `mutateSite` and `refreshSite` (`src/server/growth/siteRefresh.ts:23`): the findings are laid over the latest stored site, as its next version. Settings, name, description, branches, used or dismissed suggestions and tools that were not found again stay. A tool found again is replaced, but keeps its cache time and the label Changes. Tools the user edited or added in Studio (`editedByUser`) are left alone, and Home tools they renamed or deleted (`removedTools`) are not added again. If a tool of another branch has its name, the new one gets a number. The command then prints which tools were replaced, added or not found again, and the version to roll back to.

## If you change this

- **Hits:** `src/server/discovery/discoverSite.ts`, `src/server/growth/siteRefresh.ts` (a new field on `SiteBlueprint` that discovery fills in replaces the stored one unless it is listed there), `src/server/discovery/domAnalyzer.ts`, `src/server/discovery/apiPromoter.ts`, `src/server/discovery/headlessBrowser.ts`, `tests/discovery.test.ts`, `tests/hybrid-and-discovery.test.ts`, `tests/headless-spa.test.ts`
- **Does not hit:** `src/server/healing/tier1Fallback.ts`, `src/server/healing/tier2Synthesizer.ts`, or `src/server/healing/tier3LlmHealer.ts` (healers run at execution time, not discovery)

## Surfaces

| Surface | Role |
|---|---|
| `POST /api/sites/discover` (`src/server/routes/apiRouter.ts:526`) | HTTP trigger |
| `web2mcp discover <url>` (`src/cli/index.ts:291`) | CLI trigger |
| `siteGrower.ts` | calls it for each explored page, with `skipLinkedDetail` and `checkUrl` |
| `DiscoverModal.tsx` (`src/web/components/DiscoverModal.tsx`) | Studio UI trigger |

## See

- Objects: [site-blueprint.md](../objects/blueprint/site-blueprint.md), [site-tree.md](../objects/blueprint/site-tree.md), [tool-spec.md](../objects/blueprint/tool-spec.md), [field-recipe.md](../objects/blueprint/field-recipe.md), [captured-api-endpoint.md](../objects/blueprint/captured-api-endpoint.md)
- Source: `src/server/discovery/discoverSite.ts`
