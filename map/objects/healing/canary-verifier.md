---
type: object
cluster: healing
universe: live
status: verified
verified: 2027-01-01
branch: main
entity: src/server/healing/canaryVerifier.ts
description: Pre-commit verification gate rejecting item-count collapse and constant-value collapse in HTML/JSON heals
---

# CanaryVerifier

The **Canary Verifier** (code: `verifyHealCanary`, result `CanaryVerificationResult`) gates every candidate HTML and JSON self-heal inside `healOrchestrator.ts` before a blueprint revision is committed, rejecting catastrophic item-count collapse, constant-value collapse, or sub-threshold contract quality.

## Why this shape

A selector or JSON path repair that technically validates against 1 bogus row or emits `"Buy Now"` on every card would silently poison a live MCP server. Running `verifyHealCanary` against the candidate's extracted rows before calling `store.updateSiteToolAtomic` guarantees bad heals are rejected (`canaryPassed: false`, blueprint unchanged) while healthy heals record `canaryPassed: true` and human-readable `canaryNotes`.

## Shape

- Checks enforced:
  - Required coverage `>= 70%` and type accuracy `>= 70%`
  - Catastrophic item-count collapse guard (unfiltered collection: baseline `>= 10` -> `<= 1` item at confidence `< 0.90`, or `< 15%` of baseline when baseline `>= 8`)
  - Constant-value collapse guard (`>= 4` rows emitting identical values for a field whose baseline had `>= 2` distinct sample values)
- Output (`CanaryVerificationResult`): `{ passed: boolean, notes: string[] }` persisted onto `HealEvent.canaryPassed` / `HealEvent.canaryNotes`

Citations: `src/server/healing/canaryVerifier.ts:3-140`, `src/server/healing/healOrchestrator.ts:246-263`, `src/server/healing/healOrchestrator.ts:487-502`

## Connected to

- **owns:** `CanaryVerificationResult`
- **owned-by:** `healToolOnHtml` & `healToolOnJson` (`src/server/healing/healOrchestrator.ts:216`, `448`)
- **joins:** [heal-event.md](heal-event.md) (`canaryPassed`, `canaryNotes`)
- **looks-like-but-is-not:** `validateExtraction` (`src/server/healing/contractValidator.ts`) — `validateExtraction` checks per-row schema compliance; `verifyHealCanary` compares cross-row variance and baseline volume to catch degenerate heals.

## If you change this

- **Hits:** `src/server/healing/healOrchestrator.ts`, `src/web/components/HealTimeline.tsx` (`CanaryBadge`), `src/web/components/ToolPlayground.tsx`, `tests/v3-pillars.test.ts`
- **Does not hit:** `src/server/discovery/discoverSite.ts` (initial discovery has no prior baseline)

## Surfaces

| Surface | Role |
|---|---|
| `healOrchestrator.ts` | gates every Tier 1/2/2.5/3 HTML & JSON candidate before commit |
| `HealTimeline.tsx` / `ToolPlayground.tsx` | displays `Canary Verified` / `Canary Rejected` badge & notes |

## See

- Source: `src/server/healing/canaryVerifier.ts`
- Orchestrator: `src/server/healing/healOrchestrator.ts`
- Tests: `tests/v3-pillars.test.ts`
