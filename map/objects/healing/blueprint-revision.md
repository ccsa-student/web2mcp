---
type: object
cluster: healing
universe: live
status: verified
verified: 2027-01-01
branch: main
entity: src/shared/types.ts
description: Immutable versioned snapshot of a SiteBlueprint supporting forward-version rollback
---

# BlueprintRevision

A **Revision** (code: `BlueprintRevision`) is an immutable snapshot of a `SiteBlueprint` at a specific `version`, written on discovery, growth of the page tree, manual edit, self-heal, or rollback.

## Why this shape

Rolling back creates a new forward version (`source: 'rollback'`) instead of deleting history, so version numbers remain strictly monotonic, earlier heal events stay valid, and an operator can always undo a rollback.

## Shape

- Identity & lineage: `id` (`rev_<12hex>`), `siteId`, `version` (positive integer, unique per site), `source` (`discovery` | `heal_tier1` | `heal_tier2` | `heal_tier3` | `manual` | `rollback` | `growth`)
- Not versioned: dismissing a suggestion and searching scripts (`createRevision: false`). A rollback restores the snapshot except `agentGrowth` and `published`, which keep their current values, so the tree and suggestions of that version come back with it. A tool that is Changes now, found by its id or name, stays Changes (`keepChanges`, `src/server/store/blueprintStore.ts:163`)
- Numbering: a change gets the number after the highest one in the history (`nextVersion`, `src/server/store/blueprintStore.ts:512`). If the history has another site under the current number, because a refresh used to start again at version 1, the current site is recorded first.
- Payload: `reason`, `blueprint: SiteBlueprint` (deep-cloned snapshot), `createdAt`, `healEventId?: string`

Citations: `src/shared/types.ts:289-307`, `src/shared/schemas.ts:276-295`, `src/server/store/blueprintStore.ts:486-510`, `src/server/store/blueprintStore.ts:753-792`

## Connected to

- **owns:** snapshot of [site-blueprint.md](../blueprint/site-blueprint.md)
- **owned-by:** [blueprint-store.md](../runtime/blueprint-store.md) (`data/revisions/<siteId>.json`)
- **joins:** [heal-event.md](heal-event.md) (by `healEventId`)
- **looks-like-but-is-not:** [site-blueprint.md](../blueprint/site-blueprint.md) — `sites.json` holds only the active head; `revisions/<siteId>.json` holds the full version chain.

## If you change this

- **Hits:** `src/server/store/blueprintStore.ts:486` (`saveRevisionInternal`, `rollbackSite`), `src/server/routes/apiRouter.ts:978` (`/revisions` and `/rollback` routes), `src/web/components/HealTimeline.tsx`
- **Does not hit:** `src/server/healing/healingEngine.ts` (delegates revision creation to `store.updateSiteToolAtomic`) or `src/server/mcp/mcpServerFactory.ts`

## Surfaces

| Surface | Role |
|---|---|
| `blueprintStore.ts` (`saveSite`, `updateSiteToolAtomic`, `mutateSite`, `rollbackSite`) | writes immutable revision entries |
| `apiRouter.ts` (`GET .../revisions`, `POST .../rollback`) | reads list/single & triggers rollback |
| `HealTimeline.tsx` | displays version history & rollback button |

## See

- Source: `src/shared/types.ts`
- Store: `src/server/store/blueprintStore.ts`
