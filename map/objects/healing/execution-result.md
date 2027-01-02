---
type: object
cluster: healing
universe: live
status: verified
verified: 2027-01-02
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
- Mode & provenance: `sourceMode?: 'html' | 'json_api'`, `fallbackUsed?: boolean`, `fallbackFromTool?: string`, `pagesFetched?: number`, `hasMorePages?: boolean` (missing when the site does not show it), `stoppedEarly?` (`limit` | `failed` | `login` | `maintenance` | `repeated`), `statusCode?: number`, `capturedApis?: CapturedApiEndpoint[]`, `exits?: ExitUse[]` (which proxy served the run; Studio only)
- Healing, caching & validation: `healed: boolean`, `healEvent?: HealEvent`, `pendingHealEvent?: HealEvent`, `cached?: boolean`, `cacheAgeMs?: number`, `validation: ValidationResult` (`valid`, `failureKind`, `requiredCoverage`, `typeAccuracy`, `issues`)
- Failure classification: `error?: string`, `errorKind?: 'transient_http' | 'dom_drift' | 'validation_failed' | 'invalid_input' | 'not_found' | 'auth_expired' | 'bot_blocked' | 'needs_approval'` (a changing tool was run without the user's yes, and nothing was sent)
- Trust: `trust?: AnswerTrust` (`readAt`, `fromCache`, `certainty` `high` | `medium` | `low`, `reasons`), only for tools that read (`describeTrust`, `src/server/healing/answerTrust.ts`; `tests/answer-trust.test.ts`). `warning?: string` says which values may be wrong
- Empty searches: `filteredFromList`, `emptyList`, `uncheckedList`, `unreadPage` say how much an empty answer can be believed ([execute-and-heal.md](../../processes/execute-and-heal.md))
- A `price` field also gives `<name>_amount` (number) and `<name>_currency` (code) in each row when certain (`src/shared/prices.ts`, `src/server/healing/priceValues.ts`; `tests/written-prices.test.ts`)
- `note?: string`: which selector an action run used instead of a lost one

Citations: `src/shared/types.ts:393-448`, `src/server/healing/healingEngine.ts:273`, `src/server/healing/authGuard.ts:138`

## Connected to

- **owns:** `ValidationResult`, optional [heal-event.md](heal-event.md)
- **owned-by:** transient (returned per invocation, not persisted directly)
- **joins:** [site-blueprint.md](../blueprint/site-blueprint.md) (by `siteId` + `blueprintVersion`), [tool-spec.md](../blueprint/tool-spec.md) (by `toolName`)
- **looks-like-but-is-not:** `HealthCheckResult` (`src/shared/types.ts:460`) — a health check aggregates multiple `ToolHealthSummary` outcomes for a site.

## If you change this

- **Hits:** `src/server/healing/healingEngine.ts:273`, `src/server/routes/apiRouter.ts:308` (`handleToolInvocation` HTTP status mapping including `auth_expired -> 401` and `needs_approval -> 409`), `src/server/mcp/mcpServerFactory.ts`, `src/server/openapi/generator.ts`, `src/server/watchdog/scheduler.ts:270`, `src/web/components/ToolPlayground.tsx`, and `server.mjs`, which builds its own answer and `trustOf` (`src/server/export/portableExporter.ts:3223`)
- **Does not hit:** `src/server/store/blueprintStore.ts` (never persisted to disk)

## Surfaces

| Surface | Role |
|---|---|
| `executeTool` (`src/server/healing/healingEngine.ts:273`) | produces |
| `apiRouter.ts` / `createV1RestRouter` | serializes JSON & maps `errorKind` to HTTP `200`/`400`/`401`/`404`/`409`/`502`. A changing tool answers `202` with a [request](../runtime/action-request.md) instead |
| `mcpServerFactory.ts` | returns JSON text content (with `warning` and `trust`) & sets `isError: !result.ok` |
| `scheduler.ts` (`createWatchdogScheduler`) | reads `ok`, `healed`, `errorKind` to compute `SiteStatus` |

## See

- Source: `src/shared/types.ts`
- Producer: `src/server/healing/healingEngine.ts`
