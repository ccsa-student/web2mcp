---
type: object
cluster: healing
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/healing/quietChange.ts
description: What a tool returned before, used to notice and repair quiet changes
---

# ToolReference

A **Reference** (code: `ToolReference`) is what a tool returned on earlier good runs. Comparing a new answer with it finds quiet changes: the answer passes validation but is wrong.

## Why this shape

A changed page can keep every selector matching and still give other values, such as a former price, or fewer items. Only earlier values show this, so they are kept beside the site, not in it: they change often, are not versioned and are never exported.

## Shape

- `recipe` (hash of the address, container, body, defaults and field places; another recipe means the reference no longer counts), `learnedAt`, `count`, `leftOut?`, `places?`, `rows` (at most 60, values of at most 300 characters), `accepted?` (doubts the user took as right, at most 50)
- A usual call is one with the default values (`isUsualCall`); only such calls are compared and learned from, at most hourly. Changing and `structured` tools are skipped
- Findings (`findQuietChanges`): a known value that the page shows elsewhere, known items standing next to the list, or one text for every item where it used to differ
- Repair (`repairQuietChange`, lists only): the selectors are moved to the known values and pass [canary-verifier.md](canary-verifier.md); `healPolicy` `off` and `propose` hold. Otherwise the answer carries `warning` and the tool `needsLook`

Citations: `src/shared/types.ts:137`, `src/server/healing/quietChange.ts:407`, `src/server/healing/quietChange.ts:472`, `src/server/healing/quietChange.ts:518`

## Connected to

- **owns:** none
- **owned-by:** [blueprint-store.md](../runtime/blueprint-store.md) (`references/<siteId>.json`)
- **joins:** [tool-spec.md](../blueprint/tool-spec.md) (by tool id; `needsLook`), [heal-event.md](heal-event.md), [execution-result.md](execution-result.md) (`warning`, `trust`)
- **looks-like-but-is-not:** `SemanticFingerprint.sampleValues`, which are taken at discovery and guide repairs; a first reference is built from them for a list the user has not edited

## If you change this

- **Hits:** `src/server/healing/quietWatch.ts`, `src/server/healing/quietChange.ts`, `src/server/healing/healOrchestrator.ts` (`quietRepair`), `src/server/healing/saveRepair.ts` (carries the reference to the repaired recipe), `src/server/watchdog/scheduler.ts`, `src/web/components/ToolPlayground.tsx`, `server.mjs` in `src/server/export/portableExporter.ts` (only names the same text for every item), `tests/quiet-changes.test.ts`, `tests/quiet-ui.test.ts`
- **Does not hit:** discovery

## Surfaces

| Surface | Role |
|---|---|
| `healingEngine.ts` / `jsonApiExecutor.ts` | call `watchQuietChanges` after a valid answer |
| **Needs a look** / **This is right** in Studio, `unlatch invoke --accept` | shows and clears the mark |

## See

- Source: `src/server/healing/quietChange.ts`, `src/server/healing/quietWatch.ts`
