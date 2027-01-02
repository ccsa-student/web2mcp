---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/store/blueprintStore.ts
description: Pure-JS atomic temp-file-rename JSON persistence layer with cross-process advisory file locks
---

# BlueprintStore

The **Persistence Store** (code: `BlueprintStore`, factory `createBlueprintStore`) is the zero-native-dependency JSON persistence layer under `data/` (overridable via `--data-dir` or `UNLATCH_DATA_DIR`).

## Why this shape

Using atomic temp-file-rename (`atomicWriteJson`) combined with per-key in-process queuing and cross-process advisory lock files (`<dataDir>/.locks/*.lock`, stale after 15s) prevents torn JSON writes and lets concurrent tool heals on the same site merge safely through `updateSiteToolAtomic` (`saveRepair` also keeps edits made to the tool being repaired) without requiring SQLite or native binaries.

## Shape

- Files under `dataDir` (chosen by `resolveDefaultDataDir`, `src/server/store/dataDir.ts:12`): `sites.json`, `revisions/<siteId>.json`, `heal-events.json` (capped at `MAX_HEAL_EVENTS = 500`), `references/<siteId>.json` ([tool-reference.md](../healing/tool-reference.md), lock `ref:<siteId>`, deleted with the site, never exported), `settings.json`, `.locks/<key>.lock`
- Not written by the store: `requests/` in the same folder belongs to `requestFiles.ts` ([action-request.md](action-request.md)), which finds it through `store.dataDir`
- Key methods: `listSites`, `getSite`, `saveSite`, `updateSiteToolAtomic`, `mutateSite` (change the latest stored site under a lock), `updateSiteStatus`, `markTool` (sets `needsLook` and the site status), `getReference`, `saveReference`, `acceptDoubt`, `deleteSite`, `listRevisions`, `getRevision`, `rollbackSite`, `appendHealEvent`, `listHealEvents`, `getSettings`, `getPublicSettings`, `updateSettings`, `updateProxies`
- Encrypted on disk (`src/server/store/secretCrypto.ts:34`): saved site headers, LLM key, webhook secret, proxy user names and passwords
- Default export singleton: `blueprintStore` (bound to `./data`); `createApp` and CLI create stores from `UNLATCH_DATA_DIR` / `--data-dir`

Citations: `src/server/store/blueprintStore.ts:38-140`, `src/server/store/blueprintStore.ts:222-253`, `src/server/store/blueprintStore.ts:279-352`, `src/server/store/blueprintStore.ts:599-709`

## Connected to

- **owns:** [site-blueprint.md](../blueprint/site-blueprint.md), [blueprint-revision.md](../healing/blueprint-revision.md), [heal-event.md](../healing/heal-event.md), [app-settings.md](app-settings.md), [tool-reference.md](../healing/tool-reference.md)
- **owned-by:** `createApp` (`src/server/app.ts:143`) and CLI (`src/cli/index.ts:262`)
- **joins:** `resolveEffectiveLlmConfig` (`src/server/healing/tier3LlmHealer.ts:73`) inside `maskSettings`
- **looks-like-but-is-not:** `DriftLabController` (`src/server/lab/driftLabRouter.ts`) — Drift Lab state (`v1`–`v4`) is in-memory only and never stored in `data/`.

## If you change this

- **Hits:** `src/server/app.ts:143`, `src/cli/index.ts:262`, `src/server/healing/saveRepair.ts:118` (`updateSiteToolAtomic`), `src/server/routes/apiRouter.ts:505`, `src/server/mcp/mcpServerFactory.ts:376`, `src/server/watchdog/scheduler.ts:169`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/discovery/apiPromoter.ts` (pure discovery modules do not touch the store)

## Surfaces

| Surface | Role |
|---|---|
| `src/server/index.ts:16` / `src/cli/index.ts:262` | instantiates with `UNLATCH_DATA_DIR` / `--data-dir` |
| `healingEngine.ts` | writes atomic tool heals & heal events (omitted in `dryRun` or custom `url` override) |
| `siteGrower.ts` | writes branches through `mutateSite` |
| `apiRouter.ts` / `mcpServerFactory.ts` / `scheduler.ts` | reads & writes sites, revisions, events, settings |

## See

- Source: `src/server/store/blueprintStore.ts`
- Tests: `tests/store.test.ts`, `tests/quiet-changes.test.ts`
