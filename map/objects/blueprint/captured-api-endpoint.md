---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/shared/types.ts
description: JSON API address captured during headless discovery or suggested from published files, a recording or scripts, before it becomes a tool
---

# CapturedApiEndpoint

A **Captured API** (code: `CapturedApiEndpoint`) records a JSON API address that is not a tool yet: either an XHR/fetch call that Playwright observed during headless rendering, with its plain-HTTP verdict (`directHttpVerified`), or a **Suggested API** from published files, a recording or scripts (`source`).

## Why this shape

Headless browsers are expensive and unnecessary when an underlying JSON API is publicly reachable over plain HTTP. Capturing sample keys, `itemsJsonPath`, `queryParams`, and `directHttpVerified` lets discovery auto-promote the best endpoint into a `json_api` tool and lets the Studio UI distinguish **Direct HTTP Verified** endpoints from **Needs Browser Session** ones.

## Shape

- Observed response: `url`, `method` (`GET` | `POST`), `statusCode`, `contentType`, `itemCountHint`, `sampleKeys`, `itemsJsonPath`, `queryParams`, `sampleItems` (capped to 3 compact items)
- POST / GraphQL capture: `requestBody` (sanitized 16KB cap), `requestHeaders` (strict allowlist), `isGraphql`, `graphqlOperationName`, `graphqlVariables`
- Suggestion: `source` (`published` | `recorded` | `script`), `params`, `leftOut` (names of headers and secrets a recorded call also sent, at most 10; never values). A recorded endpoint holds no answer values, only the place (`itemsJsonPath`), field paths (`sampleKeys`) and next-page paths (`pagePaths`) that the row shows and a tool made from it may keep; it is kept in the memory of the session recorder until web2mcp stops: never in `site.capturedApis` or on disk. Its identity is `method` + `url` + `graphqlOperationName`
- Script suggestion: `methodGuessed` when the script does not show the method, so it is tried as GET. `dismissed` marks a published or script suggestion the user does not want
- Direct HTTP probe: `directHttpVerified?: boolean`, `directHttpStatus?: number`, `directHttpReason?: string`

Citations: `src/shared/types.ts:192-219`, `src/shared/schemas.ts:191-215`, `src/server/discovery/apiPromoter.ts:212-218`, `src/server/discovery/apiPromoter.ts:396`, `src/server/discovery/apiPromoter.ts:1147`. Promotion gives each observed query key and body variable a parameter of its own, with a unique name

## Connected to

- **owns:** none
- **owned-by:** [site-blueprint.md](site-blueprint.md) (`capturedApis`, captured ones: 15 during discovery, 30 after merges; suggestions: 40 per source, plus at most 200 dismissed)
- **joins:** [tool-spec.md](tool-spec.md) (promoted into a `sourceMode: 'json_api'` tool via `promoteCapturedApiToTool`)
- **looks-like-but-is-not:** [tool-spec.md](tool-spec.md) — a captured endpoint is an observed candidate; promotion verifies direct HTTP JSON array data and creates a `ToolSpec`.

## If you change this

- **Hits:** `src/server/discovery/headlessBrowser.ts:1361`, `src/server/discovery/apiPromoter.ts:396`, `src/server/discovery/discoverSite.ts:186`, `src/server/routes/apiRouter.ts:700` (`POST /api/sites/:slug/tools/from-api`), `src/web/components/BlueprintInspector.tsx`
- **Does not hit:** `src/server/healing/tier2Synthesizer.ts` (DOM-only) or `src/server/lab/driftLabRouter.ts`

## Surfaces

| Surface | Role |
|---|---|
| `fetchWithHeadlessBrowser` (`src/server/discovery/headlessBrowser.ts:1361`) | writes raw captured XHR responses |
| `probeCapturedApiDirectHttp` (`src/server/discovery/apiPromoter.ts:396`) | enriches `directHttpVerified`/`Status`/`Reason` for GET/POST/GraphQL |
| `runTier25EndpointRediscovery` (`src/server/healing/jsonHealer.ts:348`) | captures fresh endpoints on 404/410 drift |
| `createSessionRecorder` (`src/server/discovery/sessionRecorder.ts`) | records a browsing session in one visible window and keeps what it saw (`source: 'recorded'`) in memory; only `/api/sites/:slug/recording` returns it |
| `addPublished`, `addScriptApis` | store suggestions with `source: 'published'` and `source: 'script'` |
| `RecordingPanel.tsx`, `SuggestedApis.tsx` | record from the Map tab; add, dismiss or remove a suggestion |
| `BlueprintInspector.tsx` | renders badges & triggers 1-click promotion |

## See

- Source: `src/shared/types.ts`
- Promoter: `src/server/discovery/apiPromoter.ts`
- Process: [../../processes/suggest-apis.md](../../processes/suggest-apis.md)
