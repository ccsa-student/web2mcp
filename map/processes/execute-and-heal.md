---
type: process
universe: live
status: verified
verified: 2027-01-02
branch: main
description: Execute an HTML, Direct JSON/GraphQL/POST API, or Action Macro tool with response caching, checks of each answer, healPolicy gating (auto/propose/off), Session Vault auth checks, Canary-gated multi-tier self-healing with before/after samples, pagination, and hybrid fallback
consumes: [../objects/blueprint/site-blueprint.md, ../objects/blueprint/tool-spec.md, ../objects/blueprint/field-recipe.md, ../objects/runtime/app-settings.md, ../objects/runtime/session-vault.md, ../objects/runtime/response-cache.md, ../objects/runtime/action-request.md]
produces: [../objects/healing/execution-result.md, ../objects/healing/tool-reference.md, ../objects/healing/heal-event.md, ../objects/healing/blueprint-revision.md]
---

# execute-and-heal

Invokes a `ToolSpec` in either HTML or Direct JSON API mode, validates the extracted contract, runs multi-tier deterministic/LLM self-healing on structural drift (never on transient errors or maintenance pages), persists atomic tool updates, and falls back from `json_api` to paired HTML tools when configured.

## Input → Movement → Output

Input: a `SiteBlueprint`, `toolName`, `params`, and options (`autoHeal`, `dryRun`, `allowLocalhost`, `llmConfig`) passed to `executeTool`.
Movement: `executeTool` builds the request URL, dispatches either Direct JSON API execution (Tier 1 JSON -> Tier 2 JSON -> Tier 2.5 Playwright endpoint rediscovery -> Tier 3 JSON LLM -> optional hybrid DOM fallback) or HTML execution (extract -> validate -> Tier 1 -> Tier 2 -> Tier 3 DOM LLM -> multi-page pagination up to `maxPages: 5`), checks the answer of a tool that reads (quiet changes, empty searches, removed items, trust), and persists any non-dry-run, non-custom-URL heal atomically via `store.updateSiteToolAtomic` + `store.appendHealEvent`.
Output: an `ExecutionResult` envelope, plus (when healed) a new `BlueprintRevision` and `HealEvent`.

## Why this shape

Separating transient upstream failures (`5xx`/`429`/timeouts), legitimate zero-match searches, and explicit maintenance pages from structural drift prevents corrupting healthy blueprints; persisting via `updateSiteToolAtomic` prevents concurrent tool heals from clobbering each other; and omitting `persistStore` on `dryRun` or custom `url` overrides keeps ephemeral probes from mutating shared blueprints.

## Steps

0. A tool that changes the site is refused with `needs_approval` unless the call carries an `approval`, which only an answered [request](../objects/runtime/action-request.md) gives (`refuseWithoutYes`, `src/server/healing/healingEngine.ts:231`). This covers checks, dry runs, Code Mode and fallbacks, and it also asks the store, in case the caller's copy is old. Scheduled checks and health checks leave such tools out (`checkableTools`, `src/server/watchdog/scheduler.ts:140`; `checkSiteHealth`, `src/server/healing/healingEngine.ts:1066`). A health check also refuses a redirect to an action address (`refusesActions`, `src/server/watchdog/scheduler.ts:136`). An approved run neither reads nor fills the cache, stores no captured calls or samples, never changes the site's status, and, unless it is an action, is one attempt without retry, browser, repair or further pages.
1. Resolve target tool, effective `healPolicy` (`blueprint.healPolicy ?? 'auto'`; `'off'` disables healing), `SessionVault` context (`resolveSessionContext`, `src/server/healing/authGuard.ts:46`), `dryRun` / custom `url` override (`persistStore`), and check `ToolResponseCache` (`src/server/healing/responseCache.ts:49`) when `cacheTtlSeconds > 0`, `!skipCache`, `!dryRun`, no `approval`, and `tool.kind !== 'action'` — returning `{ cached: true, cacheAgeMs }` with zero upstream calls on hit (`src/server/healing/healingEngine.ts:436-460`).
   Before any request, a JSON tool whose inputs make it look like a changing call is refused (`isWriteCall`, `src/server/healing/healingEngine.ts:420`), and so is a page tool whose inputs lead to an action address such as `/logout` or `?action=delete` (`isActionCall`, `src/server/healing/healingEngine.ts:424`). Tools of kind `action` and a tool whose own address contains the word are not refused. `withExits` (`src/server/app.ts:99`) records which proxies served the run ([proxy-pool.md](../objects/runtime/proxy-pool.md)).
2. **Action Macro path** (`tool.kind === 'action'`): delegate to `executeActionTool` (`src/server/healing/actionExecutor.ts:81`) -> `runActionTool` (`src/server/discovery/actionRunner.ts:333`), self-healing broken step selectors, persisting `updatedSteps` atomically once all steps ran (or queueing `pending` proposal when `healPolicy === 'propose'`), and extracting post-action DOM/API data.
3. **Direct JSON / GraphQL / POST API path** (`tool.sourceMode === 'json_api'`): delegate to `executeJsonApiTool` (`src/server/healing/jsonApiExecutor.ts:125`) with same-origin session cookies, `auth_expired` non-mutating guard (`authGuard.ts:138`), `extractJsonToolData`, `validateExtraction`, JSON cursor/page/offset/`Link` pagination (`runJsonPagination`, `src/server/healing/paginationRunner.ts:425`), and `healToolOnJson` (`src/server/healing/healOrchestrator.ts:466`: Tier 1 `jsonHealer.ts:63`, Tier 2 `jsonHealer.ts:186`, Tier 2.5 `jsonHealer.ts:348`, Tier 3 `jsonLlmHealer.ts`). If unhealable (not maintenance) and `fallbackToolName` is set, invoke paired HTML tool with `fallbackUsed: true`.
4. **HTML path**: fetch with `fetchPage` (the body is decoded in its own encoding, `bodyDecoder`, `src/server/discovery/decodeBody.ts`) (same-origin cookies/headers and optional headless `scrollPasses` from `resolveHeadlessScrollPasses`, `src/server/healing/paginationRunner.ts:185`), guard `auth_expired` on `401`/`403`/login redirects/password walls, extract & validate, and on structural drift run `healToolOnHtml` (`src/server/healing/healOrchestrator.ts:229`: Tier 1 -> Tier 2 -> Tier 3 LLM).
5. **Canary Verification Gate, Before/After Samples & Proposal Policy**: both `healToolOnHtml` and `healToolOnJson` run `verifyHealCanary` (`src/server/healing/canaryVerifier.ts:30`) and capture bounded `beforeSamples` / `afterSamples` (`compactHealSamples`, `<= 2` rows, `<= 120`-char strings). Rejected heals log `canaryPassed: false` without mutating the blueprint. Under `healPolicy: 'propose'`, passing heals append a `status: 'pending'` `HealEvent` with `proposedTool` without mutating the blueprint and return `pendingHealEvent` until resolved via `approvePendingHeal` or `rejectPendingHeal` (`src/server/store/blueprintStore.ts:886-1047`). Under `healPolicy: 'auto'`, passing heals preserve/heal pagination (`preserveOrHealPagination`), commit via `saveRepair` (`src/server/healing/saveRepair.ts:110`), invalidate `toolResponseCache`, and log `canaryPassed: true`.
   **Edits made meanwhile are kept.** Auto repairs, action-step repairs and approvals all go through `saveRepair`, which applies the repair to the tool as it is now, under the store lock (`applyRepair`, `src/server/healing/saveRepair.ts:45`). A field or step that was changed or removed meanwhile is left as it is and named in the notes. The repair is dropped if the address, container or items path changed, or if nothing of it applies. A pending event keeps the tool it was made from (`baseTool`), and approving it answers `409` when it no longer fits.
6. For HTML list/search tools with `maxPages > 1` (`1`–`5`), follow `paginationSelector` links via `runHtmlPagination` (`src/server/healing/paginationRunner.ts:221`) with SSRF and cycle protection, reporting `pagesFetched`, and store successful non-healed results in `ToolResponseCache` when `cacheTtlSeconds > 0`. Rows of later pages are merged and their dates read together (`gatherPages`, `src/server/healing/laterPages.ts`). The result says when reading stopped early (`stoppedEarly`) and whether the site has more (`hasMorePages`) ([pagination-runner.md](../objects/healing/pagination-runner.md)).
7. **Quiet changes.** A valid answer to a usual call of a tool that reads is compared with what the tool returned before (`watchQuietChanges`, `src/server/healing/quietWatch.ts`). Values or items that the page still shows but the tool no longer reads are repaired for lists where possible, else the answer carries a `warning` and the tool is marked `needsLook` ([tool-reference.md](../objects/healing/tool-reference.md)).
8. **Empty searches.** When a search that may be empty gives nothing, a test search for an item that the site has decides whether nothing matches or the tool is broken (`settleEmptySearch`, `src/server/healing/emptySearch.ts`, with `knownItem.ts`). A test that works after a repair runs the call again; a test that fails gives `ok: false` with `BROKEN_SEARCH`. Tests are kept for 10 minutes. The Watchdog runs the same test (`testSearch`).
9. **Removed items.** For a `detail` tool, `404`/`410`, or a page that says the item is gone or sent the address elsewhere (`judgeItemPage`, `src/server/healing/removedItem.ts`), gives `errorKind: 'not_found'` and no repair. When this is not certain, the answer carries a `warning`; `acceptChange` stops it.
10. **Prices and trust.** `executeTool` adds `<name>_amount` and `<name>_currency` to the rows (`withPrices`, `src/server/healing/priceValues.ts`) and, for a tool that reads, `trust` (`describeTrust`, `src/server/healing/answerTrust.ts`).

## If you change this

- **Hits:** `src/server/healing/healingEngine.ts`, `src/server/healing/contractValidator.ts`, `src/server/healing/jsonHealer.ts`, `src/server/healing/tier1Fallback.ts`, `src/server/healing/tier2Synthesizer.ts`, `src/server/healing/tier3LlmHealer.ts`, `src/server/healing/saveRepair.ts`, `tests/keep-edits.test.ts`, `tests/healing.test.ts`, `tests/json-api-promotion.test.ts`, `tests/hybrid-and-discovery.test.ts`, `tests/multi-page.test.ts`, `tests/quiet-changes.test.ts`, `tests/empty-search.test.ts`, `tests/removed-items.test.ts`, `tests/answer-trust.test.ts`, and `src/server/export/portableExporter.ts` (copies of several of these rules, [portable-exporter.md](../objects/runtime/portable-exporter.md))
- **Does not hit:** `src/server/middleware/security.ts` or `src/server/openapi/generator.ts` (unless `ExecutionResult` shape changes)

## Surfaces

| Surface | Role |
|---|---|
| `POST /api/sites/:slug/tools/:toolName/invoke` & `POST /api/v1/:slug/:toolName` | REST triggers |
| `mcpServerFactory.ts` / `stdioRunner.ts` | MCP tool-call triggers |
| `requestDesk.ts:192` | runs a changing tool after the yes |
| `scheduler.ts` (`createWatchdogScheduler`) | periodic background health check trigger |
| `unlatch invoke` / `unlatch check` (`src/cli/index.ts:707-790`) | CLI triggers |

## See

- Objects: [execution-result.md](../objects/healing/execution-result.md), [heal-event.md](../objects/healing/heal-event.md), [canary-verifier.md](../objects/healing/canary-verifier.md), [pagination-runner.md](../objects/healing/pagination-runner.md), [response-cache.md](../objects/runtime/response-cache.md), [tool-reference.md](../objects/healing/tool-reference.md), [action-runner.md](../objects/runtime/action-runner.md), [action-request.md](../objects/runtime/action-request.md), [session-vault.md](../objects/runtime/session-vault.md), [blueprint-revision.md](../objects/healing/blueprint-revision.md), [tool-spec.md](../objects/blueprint/tool-spec.md)
- Source: `src/server/healing/healingEngine.ts`
- An archived copy is read by another path, with no repair and nothing saved: `runArchived` (`src/server/archive/archivedRun.ts`, `unlatch invoke --at`)
