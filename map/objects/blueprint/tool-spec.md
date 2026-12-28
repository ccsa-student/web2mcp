---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2026-12-28
branch: main
entity: src/shared/types.ts
description: Single callable MCP/REST tool contract supporting HTML CSS extraction or Direct JSON API mode
---

# ToolSpec

A **Tool** (code: `ToolSpec`) defines one callable operation (`collection`, `detail`, `search`, or `structured`) exposed over MCP, REST (`/api/v1/:slug/:toolName`), and OpenAPI 3.1.

## Why this shape

One unified spec handles both HTML DOM extraction (`sourceMode: 'html'` or omitted, using `containerSelector` + `paginationSelector`) and **Direct JSON API** execution (`sourceMode: 'json_api'`, using `itemsJsonPath` + optional `fallbackToolName`), letting `executeTool` dispatch, validate, self-heal, and fall back transparently.

## Shape

- Identity & HTTP: `id`, `name`, `description`, `kind` (`collection` | `detail` | `search` | `structured`), `method`, `urlTemplate`
- Mode & fallback: `sourceMode?: 'html' | 'json_api'`, `fallbackToolName?: string` (links a `json_api` tool to its paired HTML tool)
- Container / JSON root: `containerSelector`, `containerFallbackSelectors`, `containerFingerprint`, `paginationSelector`, `itemsJsonPath`, `minItems`
- Contract: `params: ToolParam[]`, `fields: FieldRecipe[]`, `baselineSampleCount`, `lastVerifiedAt`

Citations: `src/shared/types.ts:63-97`, `src/shared/schemas.ts:66-101`

## Connected to

- **owns:** [field-recipe.md](field-recipe.md)
- **owned-by:** [site-blueprint.md](site-blueprint.md)
- **joins:** [execution-result.md](../healing/execution-result.md) (by `toolName`), [heal-event.md](../healing/heal-event.md) (by `toolName`)
- **looks-like-but-is-not:** [captured-api-endpoint.md](captured-api-endpoint.md) — a captured endpoint is raw discovery telemetry; it becomes a `ToolSpec` only after promotion (`promoteCapturedApiToTool`).

## If you change this

- **Hits:** `src/shared/schemas.ts:78` (`toolSpecSchema`), `src/server/healing/healingEngine.ts:1235` (`executeTool`), `src/server/healing/contractValidator.ts:176`, `src/server/mcp/mcpServerFactory.ts:138`, `src/server/openapi/generator.ts:186`
- **Does not hit:** `src/server/middleware/security.ts` or `src/server/lab/driftLabRouter.ts`

## Surfaces

| Surface | Role |
|---|---|
| `analyzeDomForTools` / `promoteCapturedApiToTool` | writes during discovery or API promotion |
| `executeTool` (`src/server/healing/healingEngine.ts:1235`) | reads & heals atomically |
| `mcpServerFactory` / `generateOpenApiSpec` | reads `params` & `fields` to build schemas |
| `ToolPlayground.tsx` (`src/web/components/ToolPlayground.tsx`) | reads `params` & invokes via REST |

## See

- Source: `src/shared/types.ts`
- Schema: `src/shared/schemas.ts`
