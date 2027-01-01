---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-01
branch: main
entity: src/server/discovery/actionRunner.ts
description: Pooled SSRF-safe Playwright action macro executor with deterministic step-selector self-healing
---

# ActionRunner

The **Action Macro Runner** (code: `runActionTool` in `actionRunner.ts`, orchestrated by `executeActionTool` in `actionExecutor.ts`) executes interactive browser steps (`click`, `fill`, `select`, `wait`, `scroll`) inside the pooled SSRF-safe Playwright + Edge context and self-heals broken step selectors before extracting post-action DOM or captured XHR data. An action tool counts as "Changes" unless the user says otherwise, so it normally runs for an approved [request](action-request.md).

## Why this shape

Some pages only reveal data after clicking a tab, filling a form, or triggering a client-side filter. Executing `ActionStep[]` via `withPooledPlaywrightPage` preserves SSRF route guards and vaulted `storageState`, while deterministic fallback + semantic recovery (`fallback_selector` -> `semantic_recovery`) repairs stale click/fill selectors and persists `updatedSteps` atomically via `updateSiteToolAtomic`, only after every step ran. An approved run must also tell "the site answered" from "nobody knows", so it watches what the page sends after the first step that can change something and waits for the answer.

## Shape

- Step contract (`ActionStep`): `type` (`click` | `fill` | `select` | `wait` | `scroll`), `selector?`, `fallbackSelectors?`, `paramName?`, `value?`, `timeoutMs?`, `description?`
- Options (`RunActionToolOptions`): besides the address, steps and values, `approval?`, `actsByOpening?` and `healedSteps?`, a list that the runner fills in, so that repairs are known even after a failure
- Result (`RunActionToolResult`): `ok`, `url`, `html`, `text` (what the page shows), `statusCode`, `capturedApis`, `updatedSteps: ActionStep[]`, `error?`
- Approved runs only: `approval.onAct()` is called before the first step that can change the site, or before the page is opened if its address holds a given value (`actsByOpening`, from `hasFilledAddress`, `src/server/healing/toolUrlBuilder.ts:181`). Opening the page is itself watched as the send only if no later step can change something. Every request other than `GET`, `HEAD` or a `ping` to the page's own host or its sub-domains is watched; an answer of 400 or above, or none, is a failure. Confirm and prompt boxes are answered "no" and reported, an answer in a new window is reported as unreadable, and a last step after which nothing is sent is a failure

Citations: `src/shared/types.ts:86-94`, `src/server/discovery/actionRunner.ts:14-46`, `src/server/discovery/actionRunner.ts:333-585`, `src/server/discovery/headlessBrowser.ts:1200-1264`, `src/server/healing/actionExecutor.ts:80`

## Connected to

- **owns:** `HealedActionStep` and the post-action HTML/XHR snapshot
- **owned-by:** `executeTool` (`src/server/healing/healingEngine.ts:255`) via `executeActionTool` (`src/server/healing/actionExecutor.ts:80`)
- **joins:** [tool-spec.md](../blueprint/tool-spec.md) (`kind: 'action'`, `actionSteps`), [session-vault.md](session-vault.md) (`storageState`), [action-request.md](action-request.md) (`approval`)
- **looks-like-but-is-not:** `fetchWithHeadlessBrowser` (`src/server/discovery/headlessBrowser.ts`) — headless fetch only loads and scrolls a URL; `runActionTool` drives multi-step interactive controls and repairs broken action selectors.

## If you change this

- **Hits:** `src/server/healing/actionExecutor.ts`, `src/server/healing/healingEngine.ts`, `src/shared/schemas.ts:91-101`, `src/server/discovery/headlessBrowser.ts`, `tests/v3-pillars.test.ts`, `tests/action-requests.test.ts`
- **Does not hit:** `src/server/discovery/apiPromoter.ts` or `src/server/healing/jsonApiExecutor.ts`

## Surfaces

| Surface | Role |
|---|---|
| `executeActionTool` (`src/server/healing/actionExecutor.ts:80`) | executes steps, persists `updatedSteps` atomically (after an approved run only the steps: no captured calls, no samples), extracts results, and says in `note` which selector was used instead of a lost one |
| `BlueprintInspector.tsx` / `ToolPlayground.tsx` | displays the `Action Macro` and "Changes" badges; the Playground creates a request |

## See

- Source: `src/server/discovery/actionRunner.ts`
- Executor: `src/server/healing/actionExecutor.ts`
- Tests: `tests/v3-pillars.test.ts`, `tests/action-requests.test.ts`
