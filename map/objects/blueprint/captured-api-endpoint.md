---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2026-12-29
branch: main
entity: src/shared/types.ts
description: XHR/fetch JSON endpoint captured during headless discovery and probed for direct HTTP promotion
---

# CapturedApiEndpoint

A **Captured API** (code: `CapturedApiEndpoint`) records a JSON XHR/fetch endpoint observed by Playwright during headless rendering, together with its plain-HTTP direct-probe verdict (`directHttpVerified`).

## Why this shape

Headless browsers are expensive and unnecessary when an underlying JSON API is publicly reachable over plain HTTP. Capturing sample keys, `itemsJsonPath`, `queryParams`, and `directHttpVerified` lets discovery auto-promote the best endpoint into a `json_api` tool and lets the Studio UI distinguish **Direct HTTP Verified** endpoints from **Needs Browser Session** ones.

## Shape

- Observed response: `url`, `method` (`GET` | `POST`), `statusCode`, `contentType`, `itemCountHint`, `sampleKeys`, `itemsJsonPath`, `queryParams`, `sampleItems` (capped to 3 compact items)
- POST / GraphQL capture: `requestBody` (sanitized 16KB cap), `requestHeaders` (strict allowlist), `isGraphql`, `graphqlOperationName`, `graphqlVariables`
- Suggestion: `source` (`published` | `recorded` | `script`), `params`, `leftOut` (names of headers and secrets a recorded call also sent, at most 10; never values). A recorded endpoint holds no answer values, only the place (`itemsJsonPath`), field paths (`sampleKeys`) and next-page paths (`pagePaths`) that the row shows and a tool made from it may keep; it is kept in the memory of the session recorder, at most 40 per site, until web2mcp stops: never in `site.capturedApis` or on disk. Its identity is `method` + `url` + `graphqlOperationName`
- Direct HTTP probe: `directHttpVerified?: boolean`, `directHttpStatus?: number`, `directHttpReason?: string`

Citations: `src/shared/types.ts:134-152`, `src/shared/schemas.ts:149-167`, `src/server/discovery/apiPromoter.ts:202-208`, `src/server/discovery/apiPromoter.ts:381`, `src/server/discovery/apiPromoter.ts:1091`

## Connected to

- **owns:** none
- **owned-by:** [site-blueprint.md](site-blueprint.md) (`capturedApis`, capped at 15 during discovery and 30 on merge)
- **joins:** [tool-spec.md](tool-spec.md) (promoted into a `sourceMode: 'json_api'` tool via `promoteCapturedApiToTool`)
- **looks-like-but-is-not:** [tool-spec.md](tool-spec.md) — a captured endpoint is an observed candidate; promotion verifies direct HTTP JSON array data and creates a `ToolSpec`.

## If you change this

- **Hits:** `src/server/discovery/headlessBrowser.ts:522`, `src/server/discovery/apiPromoter.ts:378`, `src/server/discovery/discoverSite.ts:133`, `src/server/routes/apiRouter.ts:392` (`POST /api/sites/:slug/tools/from-api`), `src/web/components/BlueprintInspector.tsx`
- **Does not hit:** `src/server/healing/tier2Synthesizer.ts` (DOM-only) or `src/server/lab/driftLabRouter.ts`

## Surfaces

| Surface | Role |
|---|---|
| `fetchWithHeadlessBrowser` (`src/server/discovery/headlessBrowser.ts:522`) | writes raw captured XHR responses |
| `probeCapturedApiDirectHttp` (`src/server/discovery/apiPromoter.ts:381`) | enriches `directHttpVerified`/`Status`/`Reason` for GET/POST/GraphQL |
| `runTier25EndpointRediscovery` (`src/server/healing/jsonHealer.ts:346`) | captures fresh endpoints on 404/410 drift |
| `createSessionRecorder` (`src/server/discovery/sessionRecorder.ts`) | records a browsing session in one visible window and keeps what it saw (`source: 'recorded'`) in memory; only `/api/sites/:slug/recording` returns it |
| `RecordingPanel.tsx`, `SuggestedApis.tsx` | record from the Map tab; add or remove a suggestion |
| `BlueprintInspector.tsx` | renders badges & triggers 1-click promotion |

## See

- Source: `src/shared/types.ts`
- Promoter: `src/server/discovery/apiPromoter.ts`
