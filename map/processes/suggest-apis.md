---
type: process
universe: live
status: verified
verified: 2027-01-02
branch: main
description: Suggest reading API calls from published files, a recorded browsing session or a site's scripts, without calling them before the user adds one
consumes: [../objects/blueprint/site-blueprint.md, ../objects/blueprint/site-tree.md, ../objects/runtime/app-settings.md, ../objects/runtime/session-vault.md]
produces: [../objects/blueprint/captured-api-endpoint.md, ../objects/blueprint/site-tree.md]
---

# suggest-apis

Finds API addresses in three places and lists them as **Suggested APIs** on the Map tab: files that the site publishes, a session that the user records, and the site's own scripts.

## Input → Movement → Output

Input: a site, plus **Check published files**, **Record** or **Search scripts** on the Map tab. Discovery and the first mapping also read the published files.
Movement: each source collects calls, drops those that are not clearly reads, groups similar addresses into one pattern with inputs, and removes what the site already has.
Output: `CapturedApiEndpoint`s with a `source`, at most 40 per source. web2mcp calls none of them until the user presses **Add as tool**, which is [promote-captured-api.md](promote-captured-api.md).

## Why this shape

A description, a script or a recording shows what an address looks like, not that it is safe to call. So web2mcp offers only calls that read, and sends the first request when the user asks for it. A recording may contain private answers, so its suggestions stay in memory and hold field names, never answer values.

## Steps

1. **Published files:** `readPublished` (`src/server/discovery/publishedSources.ts:215`) reads robots.txt, up to 6 sitemap files and the first OpenAPI or Swagger JSON found at 8 usual addresses (`src/server/discovery/publishedSources.ts:32-41`), without login and with at most 15 requests. `addPublished` (`src/server/discovery/publishedSources.ts:270`) adds sitemap pages as branches and API operations as suggestions. Called by discovery (`src/server/discovery/discoverSite.ts:277`), by the first mapping and by `POST /api/sites/:slug/published` (`src/server/routes/apiRouter.ts:925`).
2. **Recording:** `createSessionRecorder` (`src/server/discovery/sessionRecorder.ts`) opens one visible browser window for at most 30 minutes and watches its JSON calls. Only the computer that runs web2mcp can start it (`src/server/routes/apiRouter.ts:888-890`). `judgeCall` (`src/server/discovery/recordedCall.ts:111`) sorts out changing calls and other hosts, `toSuggestion` (`src/server/discovery/recordedCall.ts:248`) keeps the shape. Suggestions live in the recorder until web2mcp stops. After a login in the window, the user is asked whether to save it in the Session Vault.
3. **Scripts:** `searchScripts` (`src/server/growth/siteGrower.ts:499`) loads the home page and an example page of up to 4 live branches. `readSiteScripts` (`src/server/discovery/scriptFiles.ts:83`) reads up to 40 script files without login, only from the site's own hosts unless the user names others. `addScriptApis` (`src/server/discovery/scriptApis.ts:252`) turns the addresses into GET suggestions. Scripts are read as text, never run.
4. **Reads only:** `src/server/discovery/apiPatterns.ts` decides by method, address words and inputs (`isWriteLike`, `src/server/discovery/apiPatterns.ts:115`; `isReadingCall`, `src/server/discovery/apiPatterns.ts:262`). `groupApiCalls` (`src/server/discovery/apiPatterns.ts:347`) makes the patterns, and its word lists (`WRITE_WORDS`, `NOUNS`, `READ_WORDS`) and `hasWriteWord` live in `src/server/growth/actionWords.ts`, `src/server/discovery/privateNames.ts` keeps secrets and personal values out.
5. **List:** `suggestedApis` (`src/shared/capturedApis.ts:6`). Dismissed published and script suggestions are remembered, at most 200 (`src/server/routes/apiRouter.ts:850-881`); a removed recorded one is forgotten (`src/server/routes/apiRouter.ts:822-848`).

## If you change this

- **Hits:** in `src/server/discovery/`: `publishedSources.ts`, `apiSpec.ts`, `sessionRecorder.ts`, `recordedCall.ts`, `visibleBrowser.ts`, `scriptFiles.ts`, `scriptScanner.ts`, `scriptReader.ts`, `scriptApis.ts`, `apiPatterns.ts`, `privateNames.ts`; `src/shared/robots.ts`, `src/web/components/SuggestedApis.tsx`, `src/web/components/RecordingPanel.tsx`, `tests/published-sources.test.ts`, `tests/api-spec.test.ts`, `tests/session-recording.test.ts`, `tests/script-apis.test.ts`. The rules of `apiPatterns.ts` also guard the inputs of tool runs, for JSON tools (`isWriteCall`, `src/server/healing/healingEngine.ts:381`) and page tools (`isActionCall`, `src/server/healing/healingEngine.ts:385`; in a path only the action words that the tree skips count, `BARE_ACTION` in `src/server/growth/actionWords.ts`), also in exported servers, which carry a copy ([portable-exporter.md](../objects/runtime/portable-exporter.md)); and endpoint rediscovery (`src/server/healing/jsonHealer.ts:408`)
- **Does not hit:** MCP answers, OpenAPI or exports: suggestions are not shown there (`shareableApis`, `src/server/store/headerPrivacy.ts:112`)

## Surfaces

| Surface | Role |
|---|---|
| Map tab (`SiteMap.tsx`, `RecordingPanel.tsx`, `SuggestedApis.tsx`) | starts all three, lists, adds, dismisses |
| `/api/sites/:slug/published`, `/recording`, `/scripts`, `/apis` | routes behind it |
| `SiteBlueprint.published` / `scripts` | what was read last (`src/shared/types.ts:230-248`) |

## See

- Objects: [captured-api-endpoint.md](../objects/blueprint/captured-api-endpoint.md), [site-tree.md](../objects/blueprint/site-tree.md)
- Next: [promote-captured-api.md](promote-captured-api.md)
