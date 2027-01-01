---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2026-12-31
branch: main
entity: src/shared/types.ts
description: Single callable MCP/REST tool contract supporting HTML CSS extraction or Direct JSON API mode
---

# ToolSpec

A **Tool** (code: `ToolSpec`) defines one callable operation (`collection`, `detail`, `search`, `structured`, or `action`) exposed over MCP, REST (`/api/v1/:slug/:toolName`), and OpenAPI 3.1.

## Why this shape

One unified spec handles HTML DOM extraction (`sourceMode: 'html'`), **Direct JSON API / GraphQL / POST API** execution (`sourceMode: 'json_api'`, `requestBodyTemplate`, `isGraphql`, `jsonPagination`, optional `fallbackToolName`), and **Action Macros** (`kind: 'action'`, `actionSteps`), letting `executeTool` dispatch, validate, self-heal, paginate, and fall back transparently.

## Shape

- Identity & HTTP: `id`, `name`, `description`, `kind` (`collection` | `detail` | `search` | `structured` | `action`), `method` (`GET` | `POST`), `urlTemplate`
- Mode, GraphQL, Action & pagination: `sourceMode?: 'html' | 'json_api'`, `fallbackToolName?: string`, `requestBodyTemplate?`, `isGraphql?: boolean`, `actionSteps?: ActionStep[]`, `jsonPagination?: JsonPaginationConfig`
- Place in the site: `branchId?` (the branch it belongs to; without it, Home), `useHeadless?` (this page needs a browser), `sourceCollectionTool?` (the list that a detail tool looks a `query` up in)
- Container / JSON root: `containerSelector`, `containerFallbackSelectors`, `containerFingerprint`, `paginationSelector`, `itemsJsonPath`, `minItems`
- Contract & caching: `params: ToolParam[]` (`in`: `query` | `path` | `filter` | `url` | `body` | `variable`), `fields: FieldRecipe[]`, `cacheTtlSeconds?: number` (`0`–`3600`s, `0` disables caching), `baselineSampleCount`, `lastVerifiedAt`

Citations: `src/shared/types.ts:66-125`, `src/shared/schemas.ts`

## Connected to

- **owns:** [field-recipe.md](field-recipe.md)
- **owned-by:** [site-blueprint.md](site-blueprint.md); while waiting for approval, a branch of the [site-tree.md](site-tree.md) (`proposedTools`)
- **joins:** [execution-result.md](../healing/execution-result.md) (by `toolName`), [heal-event.md](../healing/heal-event.md) (by `toolName`), [response-cache.md](../runtime/response-cache.md) (`cacheTtlSeconds`)
- **looks-like-but-is-not:** [captured-api-endpoint.md](captured-api-endpoint.md) — a captured endpoint is raw discovery telemetry; it becomes a `ToolSpec` only after promotion (`promoteCapturedApiToTool`).

## If you change this

- **Hits:** `src/shared/schemas.ts:113` (`toolSpecSchema`), `src/server/healing/healingEngine.ts:217` (`executeTool`), `src/server/healing/jsonApiExecutor.ts:113`, `src/server/healing/actionExecutor.ts:78`, `src/server/mcp/mcpServerFactory.ts:227`, `src/server/openapi/generator.ts`
- **Does not hit:** `src/server/middleware/security.ts` or `src/server/lab/driftLabRouter.ts`

## Surfaces

| Surface | Role |
|---|---|
| `analyzeDomForTools` / `promoteCapturedApiToTool` | writes during discovery or API promotion |
| `executeTool` (`src/server/healing/healingEngine.ts:217`) | reads & heals atomically |
| `mcpServerFactory` / `generateOpenApiSpec` | reads `params` & `fields` to build schemas |
| `ToolPlayground.tsx` (`src/web/components/ToolPlayground.tsx`) | reads `params` & invokes via REST |

## See

- Source: `src/shared/types.ts`
- Schema: `src/shared/schemas.ts`
