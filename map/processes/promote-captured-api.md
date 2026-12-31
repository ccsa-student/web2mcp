---
type: process
universe: live
status: verified
verified: 2026-12-29
branch: main
description: Probe a captured XHR JSON endpoint over plain HTTP and promote it into a Direct JSON API ToolSpec
consumes: [../objects/blueprint/captured-api-endpoint.md, ../objects/blueprint/site-blueprint.md]
produces: [../objects/blueprint/tool-spec.md, ../objects/blueprint/field-recipe.md, ../objects/healing/blueprint-revision.md]
---

# promote-captured-api

Verifies that a captured XHR/fetch JSON endpoint works over plain HTTP (`useHeadless: false`), synthesizes `itemsJsonPath`, `FieldRecipe`s, and `SemanticFingerprint`s from its response array, and adds a fast `sourceMode: 'json_api'` `ToolSpec` to the site blueprint.

## Input → Movement → Output

Input: a `CapturedApiEndpoint` (either auto-selected during `discoverSite` or chosen by the user via `POST /api/sites/:slug/tools/from-api`).
Movement: `probeCapturedApiDirectHttp` fetches the endpoint over plain HTTP with SSRF validation (`assertSafeUrl`), inspects the JSON payload with `findJsonItemsArray`, and rejects auth-gated (`401`/`403`) or non-array responses with `ApiPromotionError`; `promoteCapturedApiToTool` infers `FieldRecipe`s + `SemanticFingerprint`s and saves a new `manual` revision on the `SiteBlueprint`.
Output: an updated `CapturedApiEndpoint` (`directHttpVerified: true`), a new `sourceMode: 'json_api'` `ToolSpec`, and a new `BlueprintRevision` (or an honest HTTP `422` error when verification fails).

## Why this shape

Probing over plain HTTP before promotion prevents creating broken `json_api` tools from session-cookie-gated or telemetry XHR endpoints; returning HTTP `422` with `directHttpStatus` and `directHttpReason` gives the Studio UI and callers an honest explanation instead of silently saving an unusable tool.

## Steps

1. Receive `{ apiUrl, toolName? }` at `POST /api/sites/:slug/tools/from-api` (`src/server/routes/apiRouter.ts:461-546`) or invoke directly from `discoverSite` (`src/server/discovery/discoverSite.ts:133`, ranked via `scoreCapturedApiForPromotion` / `isNonPrimaryApiCandidate` at `src/server/discovery/apiPromoter.ts:202-208`).
2. Probe the GET, POST JSON, or GraphQL endpoint over plain HTTP (`Accept: application/json`, `useHeadless: false`, SSRF-checked) via `probeCapturedApiDirectHttp` (`src/server/discovery/apiPromoter.ts:381`).
3. Locate the primary object array via `findJsonItemsArray` / `findAllJsonObjectArrays` (`src/server/discovery/apiPromoter.ts:309-343`) and compact sample items via `compactSampleItems` (`src/server/discovery/apiPromoter.ts:275`).
4. If the probe returns `401`/`403`, non-JSON, or no object array, throw `ApiPromotionError` (`src/server/discovery/apiPromoter.ts:56`), mapped to HTTP `422` in `apiRouter.ts:530-538`.
5. Detect pagination (`detectJsonPagination`, `src/server/discovery/apiPromoter.ts:853`) and build `ToolSpec` (`sourceMode: 'json_api'`, `itemsJsonPath`, `requestBodyTemplate`, `isGraphql`, `jsonPagination`, `query`/`body`/`variable`/`filter` `params`, and fingerprinted `FieldRecipe`s) inside `promoteCapturedApiToTool` (`src/server/discovery/apiPromoter.ts:1091`).
6. Merge `updatedApi` into `site.capturedApis`, upsert `tool` into `site.tools`, bump `version`, persist via `store.saveSite`, and notify connected MCP clients via `notificationHub.notifySiteUpdated`.

An endpoint with a `source` must be a reading call (`isReadingCall` in `src/server/discovery/apiPatterns.ts`), otherwise it is refused before any request. The vault's cookie is sent only to the site's own origin. A recorded endpoint is found in the session recorder's memory, and adding it saves the tool only: step 6 leaves `site.capturedApis` alone.

## If you change this

- **Hits:** `src/server/discovery/apiPromoter.ts`, `src/server/discovery/discoverSite.ts`, `src/server/routes/apiRouter.ts:392`, `src/server/healing/jsonHealer.ts` (imports `findAllJsonObjectArrays` and `probeCapturedApiDirectHttp`), `tests/json-api-promotion.test.ts`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/healing/tier2Synthesizer.ts`

## Surfaces

| Surface | Role |
|---|---|
| `discoverSite` (`src/server/discovery/discoverSite.ts:133`) | auto-promotes best verified primary GET JSON endpoint |
| `POST /api/sites/:slug/tools/from-api` (`src/server/routes/apiRouter.ts:392`) | on-demand manual promotion |
| `BlueprintInspector.tsx` | 1-click **Promote to Direct API Tool** button |

## See

- Objects: [captured-api-endpoint.md](../objects/blueprint/captured-api-endpoint.md), [tool-spec.md](../objects/blueprint/tool-spec.md), [field-recipe.md](../objects/blueprint/field-recipe.md)
- Source: `src/server/discovery/apiPromoter.ts`
