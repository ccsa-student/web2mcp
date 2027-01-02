---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/discovery/visualPicker.ts
description: Sanitized iframe snapshot capture and live CSS selector preview backend for the Studio Visual Field Picker
---

# VisualPicker

The **Visual Field Picker** backend (code: `capturePickerSnapshot`, `previewPickerSelector`, `sanitizePickerHtml`, types `PickerSnapshotResponse` / `PickerSelectorPreviewResponse`) fetches a target page with SSRF protection, strips active scripts and dangerous markup, injects a zero-comment click-to-select overlay for sandboxed `<iframe sandbox="allow-scripts">` rendering, and previews CSS selector matches with inferred value types.

## Why this shape

Rendering arbitrary third-party HTML inside Studio UI would expose the app to XSS, navigation hijacking, and SSRF if done naively. Stripping `<script>`, `<iframe>`, `<object>`, `on*` handlers, `javascript:`/`vbscript:`/`data:text/html` URLs, and CSP/refresh `<meta>` tags on the server, rendering inside `<iframe sandbox="allow-scripts">` (strictly without `allow-same-origin`), and validating every URL through `fetchPage` (with DNS-resolved SSRF checks, same-origin headers, and optional `SessionVault` cookies) keeps picking safe while a bounded LRU/TTL raw HTML cache (10 entries, 10 min) keeps live selector previews fast.

## Shape

- Snapshot (`PickerSnapshotResponse`): `url`, `finalUrl`, `title`, `renderedWithHeadless`, `sanitizedHtml`, `capturedAt`
- Preview (`PickerSelectorPreviewResponse`): `containerSelector?`, `fieldSelector`, `attribute?`, `matchCount`, `containerCount`, `samples` (up to 8; a `:column(n)` selector is read as on a run), `inferredValueType`
- Bridge messages: iframe -> parent `web2mcp:picker-select` (including `canExpandParent`, `canNarrowChild`, `historyDepth`), parent -> iframe `web2mcp:picker-config` (`mode`, `containerSelector`, `highlightSelectors`) and `web2mcp:picker-nudge` (`direction: 'parent' | 'child' | 'undo'`, backed by a 25-entry selection history stack + `Alt+ArrowUp` / `Alt+ArrowDown` shortcuts in `VisualFieldPickerModal.tsx`)
- Cache: `MAX_CACHE_ENTRIES = 10`, `CACHE_TTL_MS = 10 * 60 * 1000`, cleared via `clearPickerSnapshotCache()`

Citations: `src/shared/types.ts:600-617`, `src/shared/schemas.ts:497-529`, `src/server/discovery/visualPicker.ts:17-114`, `src/server/discovery/visualPicker.ts:620-921`, `src/server/routes/apiRouter.ts:1287-1368`

## Connected to

- **owns:** HTML sanitizer (`sanitizePickerHtml`), injected picker overlay script/styles, and bounded LRU/TTL raw snapshot cache
- **owned-by:** `POST /api/sites/:slug/picker/snapshot` and `POST /api/sites/:slug/picker/preview-selector` (`src/server/routes/apiRouter.ts:1287-1368`)
- **joins:** [../blueprint/tool-spec.md](../blueprint/tool-spec.md), [../blueprint/field-recipe.md](../blueprint/field-recipe.md), [session-vault.md](session-vault.md)
- **looks-like-but-is-not:** `discoverSite` (`src/server/discovery/discoverSite.ts`) — `discoverSite` automatically infers whole blueprints, whereas `VisualPicker` lets humans visually refine or author container and field selectors on a sanitized snapshot and save via `POST /api/sites/:slug/tools`.

## If you change this

- **Hits:** `src/server/discovery/visualPicker.ts`, `src/shared/types.ts:600-617`, `src/shared/schemas.ts:497-529`, `src/server/routes/apiRouter.ts:1287-1368`, `src/web/components/VisualFieldPickerModal.tsx`, `src/web/components/BlueprintInspector.tsx`, `src/web/api/client.ts`, `tests/pillar3-ux.test.ts`, `tests/qol-and-codemode.test.ts`, `tests/ui-e2e.test.ts`
- **Does not hit:** `src/server/healing/healingEngine.ts` or `src/server/mcp/mcpServerFactory.ts`

## Surfaces

| Surface | Role |
|---|---|
| `POST /api/sites/:slug/picker/snapshot` (`src/server/routes/apiRouter.ts:1287`) | fetches and sanitizes HTML snapshot (`403` on `UnsafeUrlError`) |
| `POST /api/sites/:slug/picker/preview-selector` (`src/server/routes/apiRouter.ts:1327`) | evaluates container/field selector against cached or freshly fetched HTML |
| `VisualFieldPickerModal.tsx` (`BlueprintInspector.tsx`) | renders `<iframe sandbox="allow-scripts">`, live sample preview, and saves via `api.saveTool`; a taken name for a new tool shows at the name field |

## See

- Process: [../../processes/serve-mcp-and-api.md](../../processes/serve-mcp-and-api.md)
- Source: `src/server/discovery/visualPicker.ts`
- Tests: `tests/pillar3-ux.test.ts`, `tests/qol-and-codemode.test.ts`, `tests/ui-e2e.test.ts`
