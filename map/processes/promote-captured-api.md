---
type: process
universe: live
status: verified
verified: 2027-01-02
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

1. Receive `{ apiUrl, toolName?, method?, operation?, params? }` at `POST /api/sites/:slug/tools/from-api` (`src/server/routes/apiRouter.ts:700-806`) or invoke directly from `discoverSite` (`src/server/discovery/discoverSite.ts:186`, ranked via `scoreCapturedApiForPromotion` / `isNonPrimaryApiCandidate` at `src/server/discovery/apiPromoter.ts:212-218`).
2. Probe the GET, POST JSON, or GraphQL endpoint over plain HTTP (`Accept: application/json`, `useHeadless: false`, SSRF-checked) via `probeCapturedApiDirectHttp` (`src/server/discovery/apiPromoter.ts:396`).
3. Locate the primary object array via `findJsonItemsArray` / `findAllJsonObjectArrays` (`src/server/discovery/apiPromoter.ts:319-362`) and compact sample items via `compactSampleItems` (`src/server/discovery/apiPromoter.ts:285`).
4. If the probe returns `401`/`403`, non-JSON, or neither an object array nor (for a suggestion) a single object, throw `ApiPromotionError` (`src/server/discovery/apiPromoter.ts:64`), mapped to HTTP `422` in `apiRouter.ts:791-794`.
5. Detect pagination (`detectJsonPagination`, `src/server/discovery/apiPromoter.ts:904`) and build `ToolSpec` (`sourceMode: 'json_api'`, `itemsJsonPath`, `requestBodyTemplate`, `isGraphql`, `jsonPagination`, `query`/`body`/`variable`/`filter` `params`, and fingerprinted `FieldRecipe`s) and parameters (each key keeps its own name, made unique by `uniqueName`; non-Latin text is handled by `asciiName`) inside `promoteCapturedApiToTool` (`src/server/discovery/apiPromoter.ts:1147`).
6. Add `tool` to the latest stored site and merge `updatedApi` into `site.capturedApis` with `store.mutateSite` (`editSite`, `src/server/routes/apiRouter.ts:232`), then notify connected MCP clients. A suggestion that already has a tool returns that tool.

An endpoint with a `source` must be a reading call (`isReadingCall` in `src/server/discovery/apiPatterns.ts`) and needs an example value for each required input; otherwise it is refused before any request (`src/server/discovery/apiPromoter.ts:1151-1164`). The vault's cookie is sent only to the site's own origin. A recorded endpoint is found in the session recorder's memory, and adding it saves the tool only: step 6 leaves `site.capturedApis` alone.

## If you change this

- **Hits:** `src/server/discovery/apiPromoter.ts`, `src/server/discovery/discoverSite.ts`, `src/server/routes/apiRouter.ts:700`, `src/server/healing/jsonHealer.ts` (imports `findAllJsonObjectArrays` and `probeCapturedApiDirectHttp`), `tests/json-api-promotion.test.ts`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/healing/tier2Synthesizer.ts`

## Surfaces

| Surface | Role |
|---|---|
| `discoverSite` (`src/server/discovery/discoverSite.ts:186`) | auto-promotes best verified primary GET JSON endpoint |
| `POST /api/sites/:slug/tools/from-api` (`src/server/routes/apiRouter.ts:700`) | on-demand manual promotion |
| `SuggestedApis.tsx` (Map tab) | **Add as tool** for suggestions, see [suggest-apis.md](suggest-apis.md) |
| `BlueprintInspector.tsx` | 1-click **Promote to Direct API Tool** button |

## See

- Objects: [captured-api-endpoint.md](../objects/blueprint/captured-api-endpoint.md), [tool-spec.md](../objects/blueprint/tool-spec.md), [field-recipe.md](../objects/blueprint/field-recipe.md)
- Source: `src/server/discovery/apiPromoter.ts`
