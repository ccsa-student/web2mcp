---
type: object
cluster: runtime
universe: live
status: verified
verified: 2026-12-28
branch: main
entity: src/server/store/blueprintStore.ts
description: Pure-JS atomic temp-file-rename JSON persistence layer with cross-process advisory file locks
---

# BlueprintStore

The **Persistence Store** (code: `BlueprintStore`, factory `createBlueprintStore`) is the zero-native-dependency JSON persistence layer under `data/` (overridable via `--data-dir` or `WEB2MCP_DATA_DIR`).

## Why this shape

Using atomic temp-file-rename (`atomicWriteJson`) combined with per-key in-process queuing and cross-process advisory lock files (`<dataDir>/.locks/*.lock`, stale after 15s) prevents torn JSON writes and lets concurrent tool heals on the same site merge safely through `updateSiteToolAtomic` without requiring SQLite or native binaries.

## Shape

- Files under `dataDir`: `sites.json`, `revisions/<siteId>.json`, `heal-events.json` (capped at `MAX_HEAL_EVENTS = 500`), `settings.json`, `.locks/<key>.lock`
- Key methods: `listSites`, `getSite`, `saveSite`, `updateSiteToolAtomic`, `updateSiteStatus`, `deleteSite`, `listRevisions`, `getRevision`, `rollbackSite`, `appendHealEvent`, `listHealEvents`, `getSettings`, `getPublicSettings`, `updateSettings`
- Default export singleton: `blueprintStore` (bound to `./data`); `createApp` and CLI create stores from `WEB2MCP_DATA_DIR` / `--data-dir`

Citations: `src/server/store/blueprintStore.ts:18-97`, `src/server/store/blueprintStore.ts:145-177`, `src/server/store/blueprintStore.ts:190-256`, `src/server/store/blueprintStore.ts:336-411`

## Connected to

- **owns:** [site-blueprint.md](../blueprint/site-blueprint.md), [blueprint-revision.md](../healing/blueprint-revision.md), [heal-event.md](../healing/heal-event.md), [app-settings.md](app-settings.md)
- **owned-by:** `createApp` (`src/server/app.ts:80`) and CLI (`src/cli/index.ts:53`)
- **joins:** `resolveEffectiveLlmConfig` (`src/server/healing/tier3LlmHealer.ts:73`) inside `maskSettings`
- **looks-like-but-is-not:** `DriftLabController` (`src/server/lab/driftLabRouter.ts`) — Drift Lab state (`v1`–`v4`) is in-memory only and never stored in `data/`.

## If you change this

- **Hits:** `src/server/app.ts:80`, `src/cli/index.ts:53`, `src/server/healing/healingEngine.ts:448` (`updateSiteToolAtomic`), `src/server/routes/apiRouter.ts:229`, `src/server/mcp/mcpServerFactory.ts:154`, `src/server/watchdog/scheduler.ts:105`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/discovery/apiPromoter.ts` (pure discovery modules do not touch the store)

## Surfaces

| Surface | Role |
|---|---|
| `src/server/index.ts:16` / `src/cli/index.ts:53` | instantiates with `WEB2MCP_DATA_DIR` / `--data-dir` |
| `healingEngine.ts` | writes atomic tool heals & heal events (omitted in `dryRun` or custom `url` override) |
| `apiRouter.ts` / `mcpServerFactory.ts` / `scheduler.ts` | reads & writes sites, revisions, events, settings |

## See

- Source: `src/server/store/blueprintStore.ts`
- Tests: `tests/store.test.ts`
