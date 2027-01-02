---
type: object
cluster: healing
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/shared/types.ts
description: Audit record of a self-healing run or pending proposal with tier attempts, selector/endpoint diffs, before/after samples, and version transition
---

# HealEvent

A **Self-Heal Log Entry** (code: `HealEvent`) records one self-healing attempt against a tool, capturing every tier tried, the winning tier (`1`, `2`, or `3`), confidence, selector/endpoint diffs, and blueprint version transition.

## Why this shape

Self-healing mutates live extraction contracts; keeping an append-only, bounded audit log (`MAX_HEAL_EVENTS = 500`) with before/after `SelectorDiff`s makes every automatic repair inspectable in the Studio UI, REST API, and MCP `site://<slug>/heal-log` resource, and ties each heal to a rollbackable `BlueprintRevision`.

## Shape

- Identity & outcome: `id` (`heal_<12hex>`), `siteId`, `toolName`, `timestamp`, `status` (`healed` | `failed` | `transient_error` | `rolled_back` | `pending` | `rejected`), `winningTier?: 1 | 2 | 3` (a repair of a quiet change is tier 2, strategy `known_values`; see [tool-reference.md](tool-reference.md)), `confidence`, `durationMs`, `resolvedAt?`
- Version link: `fromVersion`, `toVersion?`, `triggerReason`
- Details: `diffs: SelectorDiff[]` (`target: 'container' | 'field' | 'endpoint'`), `attempts: HealAttempt[]`, `validationSummary?: ValidationResult`, `canaryPassed?: boolean`, `canaryNotes?: string[]`
- Trust & review: `beforeSamples?: Record<string, unknown>[]`, `afterSamples?: Record<string, unknown>[]` (compacted to `<= 2` rows, `<= 120`-char strings via `compactHealSamples`; none for a tool that changes the site, because its answer page may repeat what was typed), `proposedTool?: ToolSpec` and `baseTool?: ToolSpec` (the tool the proposal was made from; both stored while `status === 'pending'`, cleared on approve/reject)
- Approving applies the proposal with `saveRepair` to the tool as it is now: `409` if it no longer fits, or if an old event has no `baseTool` and no revision holds the version it was made for. `diffs` and `canaryNotes` then say what was applied ([execute-and-heal.md](../../processes/execute-and-heal.md))

Citations: `src/shared/types.ts:321-391`, `src/shared/schemas.ts`, `src/server/store/blueprintStore.ts:38` (`MAX_HEAL_EVENTS`), `src/server/store/blueprintStore.ts:886-1047` (`approvePendingHeal`, `rejectPendingHeal`)

## Connected to

- **owns:** `SelectorDiff[]`, `HealAttempt[]`
- **owned-by:** [blueprint-store.md](../runtime/blueprint-store.md) (`data/heal-events.json`, capped at 500)
- **joins:** [site-blueprint.md](../blueprint/site-blueprint.md) (by `siteId`), [blueprint-revision.md](blueprint-revision.md) (via `healEventId`), [execution-result.md](execution-result.md) (embedded as `healEvent`)
- **looks-like-but-is-not:** [blueprint-revision.md](blueprint-revision.md) — a `HealEvent` stores diffs and tier diagnostics; a `BlueprintRevision` stores the full restorable `SiteBlueprint` snapshot.

## If you change this

- **Hits:** `src/server/healing/healOrchestrator.ts:130` (`compactHealSamples`, `healToolOnHtml`, `healToolOnJson`), `src/server/healing/canaryVerifier.ts:30`, `src/server/healing/saveRepair.ts`, `tests/keep-edits.test.ts`, `src/server/store/blueprintStore.ts:886` (`approvePendingHeal`, `rejectPendingHeal`), `src/server/routes/apiRouter.ts:1050` (`POST /api/sites/:slug/heals/:eventId/approve|reject`, `GET /api/heal-events`), `src/server/mcp/mcpServerFactory.ts:725` (`heal-log` resource), `src/server/openapi/generator.ts`, `src/web/components/HealTimeline.tsx`
- **Does not hit:** `src/server/discovery/discoverSite.ts` (initial discovery creates a revision, not a heal event)

## Surfaces

| Surface | Role |
|---|---|
| `healingEngine.ts` / `healOrchestrator.ts` | writes via `store.appendHealEvent` (`healed`, `pending`, or `failed` with `beforeSamples`/`afterSamples`) |
| `apiRouter.ts` (`GET /api/heal-events`, `POST .../heals/:eventId/approve\|reject`) | reads & filters events, approves or rejects pending proposals (`409` on replay) |
| `mcpServerFactory.ts` (`site://<slug>/heal-log`) | reads latest 50 events for MCP clients |
| `HealTimeline.tsx` | renders Pending Heal Proposals, side-by-side Before vs. After Sample Data, diffs, and rollback |

## See

- Source: `src/shared/types.ts`
- Healing engine: `src/server/healing/healingEngine.ts`
