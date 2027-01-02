---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2027-01-02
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
- Effect: `effect?: 'reads' | 'changes'`, **What it does** in Studio. Read it only through `effectOf` (`src/shared/requests.ts:13`): without a label, `action` tools change and all others read. A changing tool runs only after the user's yes ([action-request.md](../runtime/action-request.md)). Only the user's routes set it; a repair, a rollback, finding the site again or a save without the label never turns Changes into Reads. Saving without the label does drop Reads, so an action asks again (`src/server/routes/apiRouter.ts:677-684`). A save under a name that another tool has (a new tool, or a rename) gets 409 and changes nothing (`src/server/routes/apiRouter.ts:671`). A save whose new field names repeat gets 400. Studio shows the 409 at the name field (`tests/request-api.test.ts`, `tests/ui-e2e.test.ts`)
- Mode, GraphQL, Action & pagination: `sourceMode?: 'html' | 'json_api'`, `fallbackToolName?: string`, `requestBodyTemplate?`, `isGraphql?: boolean`, `actionSteps?: ActionStep[]`, `jsonPagination?: JsonPaginationConfig`
- `needsLook?: string`: set when a run looked wrong and could not be repaired; cleared by a good run, a repair or **This is right** in Studio ([tool-reference.md](../healing/tool-reference.md))
- The user's own: `editedByUser?: true`, set when the tool is added or edited through `POST /api/sites/:slug/tools`, but not for a new cache time or label only. A refresh from the command line leaves such a tool alone
- Place in the site: `branchId?` (the branch it belongs to; without it, Home), `useHeadless?` (this page needs a browser), `sourceCollectionTool?` (the list that a detail tool looks a `query` up in)
- Container / JSON root: `containerSelector`, `containerFallbackSelectors`, `containerFingerprint`, `paginationSelector`, `itemsJsonPath`, `minItems`
- Contract & caching: `params: ToolParam[]` (`in`: `query` | `path` | `filter` | `url` | `body` | `variable`), `fields: FieldRecipe[]`, `cacheTtlSeconds?: number` (`0`–`3600`s, `0` disables caching), `baselineSampleCount`, `lastVerifiedAt`

Citations: `src/shared/types.ts:67-145`, `src/shared/schemas.ts`

## Connected to

- **owns:** [field-recipe.md](field-recipe.md)
- **owned-by:** [site-blueprint.md](site-blueprint.md); while waiting for approval, a branch of the [site-tree.md](site-tree.md) (`proposedTools`)
- **joins:** [execution-result.md](../healing/execution-result.md) (by `toolName`), [heal-event.md](../healing/heal-event.md) (by `toolName`), [response-cache.md](../runtime/response-cache.md) (`cacheTtlSeconds`), [action-request.md](../runtime/action-request.md) (by `toolName`)
- **looks-like-but-is-not:** [captured-api-endpoint.md](captured-api-endpoint.md) — a captured endpoint is raw discovery telemetry; it becomes a `ToolSpec` only after promotion (`promoteCapturedApiToTool`).

## If you change this

- **Hits:** `src/shared/schemas.ts:114` (`toolSpecSchema`), `src/server/healing/healingEngine.ts:273` (`executeTool`), `src/server/healing/jsonApiExecutor.ts:125`, `src/server/healing/actionExecutor.ts:81`, `src/server/mcp/mcpServerFactory.ts:260`, `src/server/openapi/generator.ts`
- **Does not hit:** `src/server/middleware/security.ts` or `src/server/lab/driftLabRouter.ts`

## Surfaces

| Surface | Role |
|---|---|
| `analyzeDomForTools` / `promoteCapturedApiToTool` | writes during discovery or API promotion |
| `executeTool` (`src/server/healing/healingEngine.ts:273`) | reads & heals atomically |
| `mcpServerFactory` / `generateOpenApiSpec` | reads `params` & `fields` to build schemas |
| `ToolPlayground.tsx` (`src/web/components/ToolPlayground.tsx`) | reads `params` & invokes via REST; a changing tool opens the question |

## See

- Source: `src/shared/types.ts`
- Schema: `src/shared/schemas.ts`
