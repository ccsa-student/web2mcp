---
type: object
cluster: healing
universe: live
status: verified
verified: 2026-12-29
branch: main
entity: src/shared/types.ts
description: Audit record of a self-healing run with tier attempts, selector/endpoint diffs, and version transition
---

# HealEvent

A **Self-Heal Log Entry** (code: `HealEvent`) records one self-healing attempt against a tool, capturing every tier tried, the winning tier (`1`, `2`, or `3`), confidence, selector/endpoint diffs, and blueprint version transition.

## Why this shape

Self-healing mutates live extraction contracts; keeping an append-only, bounded audit log (`MAX_HEAL_EVENTS = 500`) with before/after `SelectorDiff`s makes every automatic repair inspectable in the Studio UI, REST API, and MCP `site://<slug>/heal-log` resource, and ties each heal to a rollbackable `BlueprintRevision`.

## Shape

- Identity & outcome: `id` (`heal_<12hex>`), `siteId`, `toolName`, `timestamp`, `status` (`healed` | `failed` | `transient_error`), `winningTier?: 1 | 2 | 3`, `confidence`, `durationMs`
- Version link: `fromVersion`, `toVersion?`, `triggerReason`
- Details: `diffs: SelectorDiff[]` (`target: 'container' | 'field' | 'endpoint'`), `attempts: HealAttempt[]`, `validationSummary?: ValidationResult`, `canaryPassed?: boolean`, `canaryNotes?: string[]`

Citations: `src/shared/types.ts:206-263`, `src/shared/schemas.ts:222-278`, `src/server/store/blueprintStore.ts:20` (`MAX_HEAL_EVENTS`)

## Connected to

- **owns:** `SelectorDiff[]`, `HealAttempt[]`
- **owned-by:** [blueprint-store.md](../runtime/blueprint-store.md) (`data/heal-events.json`, capped at 500)
- **joins:** [site-blueprint.md](../blueprint/site-blueprint.md) (by `siteId`), [blueprint-revision.md](blueprint-revision.md) (via `healEventId`), [execution-result.md](execution-result.md) (embedded as `healEvent`)
- **looks-like-but-is-not:** [blueprint-revision.md](blueprint-revision.md) — a `HealEvent` stores diffs and tier diagnostics; a `BlueprintRevision` stores the full restorable `SiteBlueprint` snapshot.

## If you change this

- **Hits:** `src/server/healing/healOrchestrator.ts:89` (`healToolOnHtml`, `healToolOnJson`), `src/server/healing/canaryVerifier.ts:28`, `src/server/routes/apiRouter.ts:710` (`GET /api/heal-events`), `src/server/mcp/mcpServerFactory.ts:403` (`heal-log` resource), `src/server/openapi/generator.ts`, `src/web/components/HealTimeline.tsx`
- **Does not hit:** `src/server/discovery/discoverSite.ts` (initial discovery creates a revision, not a heal event)

## Surfaces

| Surface | Role |
|---|---|
| `healingEngine.ts` | writes via `store.appendHealEvent` |
| `apiRouter.ts` (`GET /api/heal-events`) | reads & filters by `siteSlug`/`toolName`/`outcome`/`tier` |
| `mcpServerFactory.ts` (`site://<slug>/heal-log`) | reads latest 50 events for MCP clients |
| `HealTimeline.tsx` | renders diffs and links to revision rollback |

## See

- Source: `src/shared/types.ts`
- Healing engine: `src/server/healing/healingEngine.ts`
