---
type: object
cluster: healing
universe: live
status: verified
verified: 2026-12-31
branch: main
entity: src/shared/types.ts
description: Unified response envelope returned by tool execution across REST, MCP, CLI, and Watchdog
---

# ExecutionResult

An **Execution Envelope** (code: `ExecutionResult`, OpenAPI schema: `ExecutionEnvelope`) is the uniform result returned by `executeTool` across REST `/invoke`, `/api/v1/:slug/:toolName`, MCP tool calls, CLI `invoke`, and the Watchdog scheduler.

## Why this shape

Every caller needs both the extracted `data` and machine-readable trust signals (`ok`, `validation`, `healed`, `sourceMode`, `fallbackUsed`, `errorKind`) so MCP agents, REST clients, and the Watchdog can tell transient outages (`transient_http`) apart from unhealable structural drift (`dom_drift`) or legitimate zero-match searches (`ok: true, itemCount: 0`).

## Shape

- Identity & payload: `ok`, `siteId`, `toolName`, `url`, `blueprintVersion`, `data`, `itemCount`, `durationMs`, `executedAt`
- Mode & provenance: `sourceMode?: 'html' | 'json_api'`, `fallbackUsed?: boolean`, `fallbackFromTool?: string`, `pagesFetched?: number`, `statusCode?: number`, `capturedApis?: CapturedApiEndpoint[]`, `exits?: ExitUse[]` (which proxy served the run; Studio only)
- Healing, caching & validation: `healed: boolean`, `healEvent?: HealEvent`, `pendingHealEvent?: HealEvent`, `cached?: boolean`, `cacheAgeMs?: number`, `validation: ValidationResult` (`valid`, `failureKind`, `requiredCoverage`, `typeAccuracy`, `issues`)
- Failure classification: `error?: string`, `errorKind?: 'transient_http' | 'dom_drift' | 'validation_failed' | 'invalid_input' | 'not_found' | 'auth_expired' | 'bot_blocked'`

Citations: `src/shared/types.ts:370-404`, `src/server/healing/healingEngine.ts:217`, `src/server/healing/authGuard.ts:138`

## Connected to

- **owns:** `ValidationResult`, optional [heal-event.md](heal-event.md)
- **owned-by:** transient (returned per invocation, not persisted directly)
- **joins:** [site-blueprint.md](../blueprint/site-blueprint.md) (by `siteId` + `blueprintVersion`), [tool-spec.md](../blueprint/tool-spec.md) (by `toolName`)
- **looks-like-but-is-not:** `HealthCheckResult` (`src/shared/types.ts:415`) — a health check aggregates multiple `ToolHealthSummary` outcomes for a site.

## If you change this

- **Hits:** `src/server/healing/healingEngine.ts:217`, `src/server/routes/apiRouter.ts:291` (`handleToolInvocation` HTTP status mapping including `auth_expired -> 401`), `src/server/mcp/mcpServerFactory.ts`, `src/server/openapi/generator.ts`, `src/server/watchdog/scheduler.ts:246`, `src/web/components/ToolPlayground.tsx`
- **Does not hit:** `src/server/store/blueprintStore.ts` (never persisted to disk)

## Surfaces

| Surface | Role |
|---|---|
| `executeTool` (`src/server/healing/healingEngine.ts:217`) | produces |
| `apiRouter.ts` / `createV1RestRouter` | serializes JSON & maps `errorKind` to HTTP `200`/`400`/`404`/`502` |
| `mcpServerFactory.ts` | returns JSON text content & sets `isError: !result.ok` |
| `scheduler.ts` (`createWatchdogScheduler`) | reads `ok`, `healed`, `errorKind` to compute `SiteStatus` |

## See

- Source: `src/shared/types.ts`
- Producer: `src/server/healing/healingEngine.ts`
