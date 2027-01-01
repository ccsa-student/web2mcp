---
type: process
universe: live
status: verified
verified: 2027-01-01
branch: main
description: Restore a SiteBlueprint to a historical BlueprintRevision by creating a new forward version
consumes: [../objects/healing/blueprint-revision.md, ../objects/runtime/blueprint-store.md]
produces: [../objects/blueprint/site-blueprint.md, ../objects/healing/blueprint-revision.md]
---

# rollback-revision

Restores a site's active `SiteBlueprint` to the state captured in an earlier `BlueprintRevision` by minting a new forward version (highest version + 1, `source: 'rollback'`) without deleting revision history.

## Input → Movement → Output

Input: a site `slug` (or `id`), a positive integer `version`, and an optional `reason` sent to `POST /api/sites/:slug/revisions/:version/rollback`.
Movement: `store.rollbackSite` locks `sites`, loads the target `BlueprintRevision` from `data/revisions/<siteId>.json`, deep-clones its snapshot with the highest `version` + 1, atomically updates `data/sites.json`, and appends a new `rollback` revision entry.
Output: the restored `SiteBlueprint` (at the highest version + 1) and the newly created `BlueprintRevision`.

## Why this shape

Appending a forward version instead of truncating history preserves auditability for every prior `HealEvent`, guarantees monotonic `blueprintVersion` numbers for MCP and REST clients, and lets an operator roll back a rollback.

## Steps

1. Parse and validate `:slug` and numeric `:version` in `POST /api/sites/:slug/revisions/:version/rollback` (`src/server/routes/apiRouter.ts:1007-1037`).
2. Acquire the `sites` lock and load the site's revisions inside `store.rollbackSite` (`src/server/store/blueprintStore.ts:753-792`).
3. Find the target revision (`revisions.find(r => r.version === targetVersion)`); return `404` if missing.
4. Number it after the highest version in the history (`nextVersion`, `src/server/store/blueprintStore.ts:512`), deep-clone `target.blueprint` preserving `id`, `agentGrowth` and `published` of the current site, keep the label Changes of every tool that has it now, found by id or name (`keepChanges`, `src/server/store/blueprintStore.ts:163`), and atomically write `data/sites.json`.
5. Lock `rev:<siteId>` and append the new `BlueprintRevision` with `source: 'rollback'` (`src/server/store/blueprintStore.ts:780-785`).

## If you change this

- **Hits:** `src/server/store/blueprintStore.ts:753`, `src/server/routes/apiRouter.ts:1007`, `src/web/components/HealTimeline.tsx`, `tests/store.test.ts`
- **Does not hit:** `src/server/healing/healingEngine.ts` or `src/server/discovery/discoverSite.ts`

## Surfaces

| Surface | Role |
|---|---|
| `POST /api/sites/:slug/revisions/:version/rollback` (`src/server/routes/apiRouter.ts:1007`) | HTTP trigger |
| `HealTimeline.tsx` (`src/web/components/HealTimeline.tsx`) | Studio UI rollback action |

## See

- Objects: [blueprint-revision.md](../objects/healing/blueprint-revision.md), [site-blueprint.md](../objects/blueprint/site-blueprint.md), [blueprint-store.md](../objects/runtime/blueprint-store.md)
- Source: `src/server/store/blueprintStore.ts`
