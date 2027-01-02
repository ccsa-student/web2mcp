---
type: object
cluster: healing
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/healing/paginationRunner.ts
description: Unified multi-page runner for HTML next-links, JSON cursor/page/offset/Link headers, and headless infinite scroll
---

# PaginationRunner

The **Pagination Runner** (code: `runHtmlPagination`, `runJsonPagination`, `resolveHeadlessScrollPasses`, `preserveOrHealPagination`) drives bounded multi-page extraction (`maxPages` clamped `1..5`, `MOST_PAGES` in `toolUrlBuilder.ts`) across HTML `<a rel="next">` links, JSON API `cursor`/`page`/`offset`/`link_header` pagination (including GraphQL `pageInfo.endCursor`), and headless infinite scroll passes.

## Why this shape

Centralizing HTML link traversal, RFC 5988 `Link` header parsing, GraphQL cursor variable updates, and scroll-pass clamping into one module enforces consistent SSRF checks (`assertSafeResolvedUrl`), visited-URL/cursor cycle guards, same-origin header/cookie scoping, and deterministic `pagesFetched` accounting across both `html` and `json_api` tools.

## Shape

- JSON pagination config (`JsonPaginationConfig`): `mode` (`page` | `cursor` | `offset` | `link_header`), `paramName`, `cursorJsonPath?`, `nextUrlJsonPath?`, `pageSize?`
- Later pages: rows are merged and dates settled by `gatherPages`; a page that only repeats, asks for a login, shows maintenance or fails ends the run (`judgePage`, `judgeEmptyAnswer`, `isSamePage` in `src/server/healing/laterPages.ts`). A bot challenge page stops it too. A JSON `404` on a guessed page number is the end of the list
- A link that says "newer" counts as previous, "older" as next
- Key functions: `runHtmlPagination`, `runJsonPagination`, `parseLinkHeaderNextUrl`, `resolveHeadlessScrollPasses`, `preserveOrHealPagination`, `mergeCapturedApis`

Citations: `src/shared/types.ts:97-103`, `src/server/healing/paginationRunner.ts:40-587`, `src/server/discovery/apiPromoter.ts:904` (`detectJsonPagination`)

## Connected to

- **owns:** `PaginatedResult` (`data`, `itemCount`, `pagesFetched`, `hasMorePages`, `stoppedEarly`)
- **owned-by:** `executeTool` (`src/server/healing/healingEngine.ts:273`) and `executeJsonApiTool` (`src/server/healing/jsonApiExecutor.ts:125`)
- **joins:** [tool-spec.md](../blueprint/tool-spec.md) (`paginationSelector`, `jsonPagination`), [execution-result.md](execution-result.md) (`pagesFetched`, `hasMorePages`, `stoppedEarly`)
- **looks-like-but-is-not:** `detectPaginationSelector` (`src/server/discovery/domAnalyzer.ts:37`) — detection runs at discovery time; `paginationRunner.ts` executes hops at runtime.

## If you change this

- **Hits:** `src/server/healing/healingEngine.ts`, `src/server/healing/jsonApiExecutor.ts`, `src/server/healing/healOrchestrator.ts`, `tests/v3-pillars.test.ts`, `tests/e2e-drift-lab.test.ts`, `tests/multi-page.test.ts`. `server.mjs` of an export does not follow later pages and says so in `trust` ([portable-exporter.md](../runtime/portable-exporter.md))
- **Does not hit:** `src/server/middleware/security.ts` or `src/server/lab/driftLabRouter.ts`

## Surfaces

| Surface | Role |
|---|---|
| `healingEngine.ts` | calls `runHtmlPagination` & `resolveHeadlessScrollPasses` |
| `jsonApiExecutor.ts` | calls `runJsonPagination` for cursor/page/offset/Link APIs |
| `healOrchestrator.ts` | calls `preserveOrHealPagination` after HTML heals |

## See

- Source: `src/server/healing/paginationRunner.ts`
- Detector: `src/server/discovery/apiPromoter.ts`
- Tests: `tests/v3-pillars.test.ts`, `tests/multi-page.test.ts`
