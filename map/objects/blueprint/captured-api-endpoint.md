---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2026-12-28
branch: main
entity: src/shared/types.ts
description: XHR/fetch JSON endpoint captured during headless discovery and probed for direct HTTP promotion
---

# CapturedApiEndpoint

A **Captured API** (code: `CapturedApiEndpoint`) records a JSON XHR/fetch endpoint observed by Playwright during headless rendering, together with its plain-HTTP direct-probe verdict (`directHttpVerified`).

## Why this shape

Headless browsers are expensive and unnecessary when an underlying JSON API is publicly reachable over plain HTTP. Capturing sample keys, `itemsJsonPath`, `queryParams`, and `directHttpVerified` lets discovery auto-promote the best endpoint into a `json_api` tool and lets the Studio UI distinguish **Direct HTTP Verified** endpoints from **Needs Browser Session** ones.

## Shape

- Observed response: `url`, `method`, `statusCode`, `contentType`, `itemCountHint`, `sampleKeys`, `itemsJsonPath`, `queryParams`, `sampleItems` (capped to 3 compact items)
- Direct HTTP probe: `directHttpVerified?: boolean`, `directHttpStatus?: number`, `directHttpReason?: string`

Citations: `src/shared/types.ts:115-128`, `src/shared/schemas.ts:119-132`, `src/server/discovery/headlessBrowser.ts:522`, `src/server/discovery/apiPromoter.ts:199-205`, `src/server/discovery/apiPromoter.ts:378`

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
| `probeCapturedApiDirectHttp` (`src/server/discovery/apiPromoter.ts:378`) | enriches `directHttpVerified`/`Status`/`Reason` |
| `runTier25EndpointRediscovery` (`src/server/healing/jsonHealer.ts:656`) | captures fresh endpoints on 404/410 drift |
| `BlueprintInspector.tsx` | renders badges & triggers 1-click promotion |

## See

- Source: `src/shared/types.ts`
- Promoter: `src/server/discovery/apiPromoter.ts`
