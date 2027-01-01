---
type: object
cluster: runtime
universe: live
status: verified
verified: 2026-12-31
branch: main
entity: src/server/discovery/actionRunner.ts
description: Pooled SSRF-safe Playwright action macro executor with deterministic step-selector self-healing
---

# ActionRunner

The **Action Macro Runner** (code: `runActionTool` in `actionRunner.ts`, orchestrated by `executeActionTool` in `actionExecutor.ts`) executes interactive browser steps (`click`, `fill`, `select`, `wait`, `scroll`) inside the pooled SSRF-safe Playwright + Edge context and self-heals broken step selectors before extracting post-action DOM or captured XHR data.

## Why this shape

Some pages only reveal data after clicking a tab, filling a form, or triggering a client-side filter. Executing `ActionStep[]` via `withPooledPlaywrightPage` preserves SSRF route guards and vaulted `storageState`, while deterministic fallback + semantic recovery (`fallback_selector` -> `semantic_recovery`) repairs stale click/fill selectors and persists `updatedSteps` atomically via `updateSiteToolAtomic`.

## Shape

- Step contract (`ActionStep`): `type` (`click` | `fill` | `select` | `wait` | `scroll`), `selector?`, `fallbackSelectors?`, `paramName?`, `value?`, `timeoutMs?`, `description?`
- Result (`RunActionToolResult`): `ok`, `url`, `html`, `statusCode`, `capturedApis`, `healedSteps: HealedActionStep[]`, `updatedSteps: ActionStep[]`, `error?`

Citations: `src/shared/types.ts:80-88`, `src/server/discovery/actionRunner.ts:9-38`, `src/server/discovery/actionRunner.ts:325-518`, `src/server/healing/actionExecutor.ts:78`

## Connected to

- **owns:** `HealedActionStep[]` and post-action HTML/XHR snapshot
- **owned-by:** `executeTool` (`src/server/healing/healingEngine.ts:217`) via `executeActionTool` (`src/server/healing/actionExecutor.ts:78`)
- **joins:** [tool-spec.md](../blueprint/tool-spec.md) (`kind: 'action'`, `actionSteps`), [session-vault.md](session-vault.md) (`storageState`)
- **looks-like-but-is-not:** `fetchWithHeadlessBrowser` (`src/server/discovery/headlessBrowser.ts`) — headless fetch only loads and scrolls a URL; `runActionTool` drives multi-step interactive controls and repairs broken action selectors.

## If you change this

- **Hits:** `src/server/healing/actionExecutor.ts`, `src/server/healing/healingEngine.ts`, `src/shared/schemas.ts:91-101`, `tests/v3-pillars.test.ts`
- **Does not hit:** `src/server/discovery/apiPromoter.ts` or `src/server/healing/jsonApiExecutor.ts`

## Surfaces

| Surface | Role |
|---|---|
| `executeActionTool` (`src/server/healing/actionExecutor.ts:78`) | executes steps, persists `updatedSteps` atomically, extracts results |
| `BlueprintInspector.tsx` / `ToolPlayground.tsx` | displays `Action Macro` badge and invokes via REST |

## See

- Source: `src/server/discovery/actionRunner.ts`
- Executor: `src/server/healing/actionExecutor.ts`
- Tests: `tests/v3-pillars.test.ts`
