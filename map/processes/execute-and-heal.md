---
type: process
universe: live
status: verified
verified: 2026-12-28
branch: main
description: Execute an HTML or Direct JSON API tool with validation, multi-tier self-healing, pagination, and hybrid fallback
consumes: [../objects/blueprint/site-blueprint.md, ../objects/blueprint/tool-spec.md, ../objects/blueprint/field-recipe.md, ../objects/runtime/app-settings.md]
produces: [../objects/healing/execution-result.md, ../objects/healing/heal-event.md, ../objects/healing/blueprint-revision.md]
---

# execute-and-heal

Invokes a `ToolSpec` in either HTML or Direct JSON API mode, validates the extracted contract, runs multi-tier deterministic/LLM self-healing on structural drift (never on transient errors or maintenance pages), persists atomic tool updates, and falls back from `json_api` to paired HTML tools when configured.

## Input → Movement → Output

Input: a `SiteBlueprint`, `toolName`, `params`, and options (`autoHeal`, `dryRun`, `allowLocalhost`, `llmConfig`) passed to `executeTool`.
Movement: `executeTool` builds the request URL, dispatches either Direct JSON API execution (Tier 1 JSON -> Tier 2 JSON -> Tier 2.5 Playwright endpoint rediscovery -> Tier 3 JSON LLM -> optional hybrid DOM fallback) or HTML execution (extract -> validate -> Tier 1 -> Tier 2 -> Tier 3 DOM LLM -> multi-page pagination up to `maxPages: 5`), and persists any non-dry-run, non-custom-URL heal atomically via `store.updateSiteToolAtomic` + `store.appendHealEvent`.
Output: an `ExecutionResult` envelope, plus (when healed) a new `BlueprintRevision` and `HealEvent`.

## Why this shape

Separating transient upstream failures (`5xx`/`429`/timeouts), legitimate zero-match searches, and explicit maintenance pages from structural drift prevents corrupting healthy blueprints; persisting via `updateSiteToolAtomic` prevents concurrent tool heals from clobbering each other; and omitting `persistStore` on `dryRun` or custom `url` overrides keeps ephemeral probes from mutating shared blueprints.

## Steps

1. Resolve target tool, check `dryRun` / custom `url` override (`persistStore`), and build request URL via `buildToolRequestUrl` inside `executeTool` (`src/server/healing/healingEngine.ts:294`, `src/server/healing/healingEngine.ts:1235-1285`).
2. **Direct JSON API path** (`tool.sourceMode === 'json_api'`): fetch JSON over plain HTTP, extract via `extractJsonToolData` (`src/server/healing/contractValidator.ts:176`), and validate (`validateExtraction`, `src/server/healing/contractValidator.ts:563`). On structural drift (not `isExplicitMaintenanceJson`, `src/server/healing/contractValidator.ts:89`), run `healToolOnJson` (`src/server/healing/healingEngine.ts:536`): Tier 1 (`runTier1JsonFallback`, `src/server/healing/jsonHealer.ts:342`), Tier 2 (`runTier2JsonHealer`, `src/server/healing/jsonHealer.ts:465`), Tier 2.5 Playwright rediscovery on 404/410 (`runTier25EndpointRediscovery`, `src/server/healing/jsonHealer.ts:656`), and Tier 3 LLM (`runTier3JsonLlmHealer`, `src/server/healing/jsonHealer.ts:1085`). If still unhealable (or `401`/`403`) and `fallbackToolName` is set (and not maintenance), invoke the paired HTML tool with `fallbackUsed: true`.
3. **HTML path**: fetch with `fetchPage` (`src/server/discovery/fetcher.ts:465`, same-origin header scoping via `getSameOriginHeaders`), extract with `extractToolData` (`src/server/healing/contractValidator.ts:432`), and validate (`validateExtraction`, `src/server/healing/contractValidator.ts:563`).
4. On HTML structural drift (and `autoHeal` enabled), run `healToolOnHtml` (`src/server/healing/healingEngine.ts:341`): Tier 1 (`runTier1Fallback`, `src/server/healing/tier1Fallback.ts:80`), Tier 2 (`runTier2Synthesizer`, `src/server/healing/tier2Synthesizer.ts:675`), and Tier 3 LLM (`runTier3LlmHealer`, `src/server/healing/tier3LlmHealer.ts:594`, including OpenRouter reasoning multi-turn refinement).
5. When a tier succeeds, preserve/re-detect `paginationSelector`, commit atomically via `store.updateSiteToolAtomic` (`src/server/store/blueprintStore.ts:336`), and log via `store.appendHealEvent` (`src/server/store/blueprintStore.ts:501`).
6. For list/search tools with `maxPages > 1` (`1`–`5`), follow `paginationSelector` next-page links with `assertSafeUrl` and cycle protection (`src/server/healing/healingEngine.ts:1399`), reporting `pagesFetched`.

## If you change this

- **Hits:** `src/server/healing/healingEngine.ts`, `src/server/healing/contractValidator.ts`, `src/server/healing/jsonHealer.ts`, `src/server/healing/tier1Fallback.ts`, `src/server/healing/tier2Synthesizer.ts`, `src/server/healing/tier3LlmHealer.ts`, `tests/healing.test.ts`, `tests/json-api-promotion.test.ts`, `tests/hybrid-and-discovery.test.ts`
- **Does not hit:** `src/server/middleware/security.ts` or `src/server/openapi/generator.ts` (unless `ExecutionResult` shape changes)

## Surfaces

| Surface | Role |
|---|---|
| `POST /api/sites/:slug/tools/:toolName/invoke` & `POST /api/v1/:slug/:toolName` | REST triggers |
| `mcpServerFactory.ts` / `stdioRunner.ts` | MCP tool-call triggers |
| `scheduler.ts` (`createWatchdogScheduler`) | periodic background health check trigger |
| `web2mcp invoke` / `web2mcp check` (`src/cli/index.ts:126-190`) | CLI triggers |

## See

- Objects: [execution-result.md](../objects/healing/execution-result.md), [heal-event.md](../objects/healing/heal-event.md), [blueprint-revision.md](../objects/healing/blueprint-revision.md), [tool-spec.md](../objects/blueprint/tool-spec.md)
- Source: `src/server/healing/healingEngine.ts`
