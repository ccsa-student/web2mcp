# Asking First Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** No tool that changes a website runs until the user has seen the exact values and said yes, and then it runs once.

**Architecture:** The engine refuses every tool whose effect is `changes` unless the call carries an approval. Callers (MCP, REST, CLI, Studio) hand such calls to a **request desk**, which saves a request in the data folder, waits for an answer, and is the only code that passes an approval to the engine. Each request is a folder of files that are written once, so Studio and separate stdio processes can share it without locks.

**Tech Stack:** TypeScript ESM, Express, zod 4, `@modelcontextprotocol/sdk` 1.32 (`Server.elicitInput`), playwright-core, React + Tailwind, Electron, vitest 3.

**Spec:** `docs/superpowers/specs/2026-12-31-website-actions-design.md` (this is part 1 of its "Order of work")

## Global Constraints

- No code comments in `src/**`, `tests/**`, `scripts/**` or root configs. Concise code, nothing beyond the task, no tautological tests.
- Windows PowerShell 5.1: `npm.cmd`, `npx.cmd`, `;` instead of `&&`.
- No test contacts a real website.
- "If the effect is unclear, it is Changes. Only the user can relabel a tool, in Studio."
- "A Changes tool is never run by scheduled checks, health checks, repairs, retries, growth or a dry run."
- A call answers within 45 seconds. A request expires after 15 minutes. 5 waiting per site. Repeat warning within 10 minutes. Still sending after 2 minutes is Unclear. The log keeps 200.
- Values are encrypted on disk with `createSecretCrypto(dataDir)`.
- The in-app question is off by default. Box text: **Also let me answer in my AI app**.
- Run each task's tests plus `npx.cmd vitest run tests/no-comments.test.ts` before its commit. Commit on the current branch only; never push.

## Decisions made here

The spec leaves these open, or they follow from building part 1 alone.

- `ToolEffect` is `'reads' | 'changes'` for now. Part 3 adds `'downloads'`.
- Changes tools are left out of checks entirely. The "is the form still there" check comes with forms in part 2.
- There is no "Refused" result yet, because today's action tools cannot recognise a form's error. Part 2 adds it.
- An approved run may find a moved field or button again, as today, including by its description. It still clicks once. The repair is saved (or proposed, by the site's repair setting) only if every step ran, and the request's `note` says what was used instead.
- A server in Code Mode also offers Changes tools as normal tools. Otherwise its agents could not reach them.
- Two processes proposing the same values in the same instant can each create a request. Each still needs its own yes.
- A request number is six digits.
- The Drift Lab practice site comes with forms in part 2. This part uses a small test server.

## Review Focus

1. The tool or site is edited, switched off or deleted while its question is open: nothing is sent, and the result says why. (Task 4)
2. The site takes the click but never answers: Unclear, and nothing is clicked again. (Task 2, Task 4)
3. A value the agent left out has a default: the question shows the default, and exactly that is sent. (Task 4)
4. One request file is damaged: the other requests still show and can be answered. (Task 3)
5. The site's answer contains a saved header value: agents see `[hidden header]`. (Task 6)

## Files

| File | Responsibility |
|---|---|
| `src/shared/requests.ts` (new) | `effectOf`, `REQUEST_LIMITS`, `isFinished`, `requestMessage` |
| `src/server/requests/requestFiles.ts` (new) | Request folders on disk: create, claim, finish, list, clear |
| `src/server/requests/requestDesk.ts` (new) | Rules: propose, answer, send, wait, watch |
| `src/server/requests/requestRouter.ts` (new) | `/api/requests` |
| `src/server/mcp/askInApp.ts` (new) | The question inside the AI app |
| `src/web/components/RequestsPanel.tsx`, `RequestCard.tsx` (new) | The Requests tab, and one request with Send / Don't send |
| `tests/helpers/orderSite.ts` (new) | A local site that counts what it receives |

---

### Task 1: Effects and the gate

**Files:**
- Create: `src/shared/requests.ts`, `tests/action-requests.test.ts`
- Modify: `src/shared/types.ts`, `src/shared/schemas.ts` (`toolSpecSchema`), `src/server/healing/healingEngine.ts`, `src/server/watchdog/scheduler.ts` (`checkableTools`), `src/server/mcp/mcpServerFactory.ts` (`McpToolExecutor` options), `src/server/app.ts`, `src/server/mcp/stdioRunner.ts`, `src/server/routes/apiRouter.ts` (`handleToolInvocation` status)
- Test: `tests/action-requests.test.ts`, `tests/v3-pillars.test.ts`

**Interfaces:**
- Produces:
  - `type ToolEffect = 'reads' | 'changes'`; `ToolSpec.effect?: ToolEffect`; `ExecutionErrorKind` gains `'needs_approval'`
  - `effectOf(tool: Pick<ToolSpec, 'kind' | 'effect'>): ToolEffect`, which is `tool.effect`, else `changes` for kind `action`, else `reads`
  - `interface Approval { onAct(): void }` in `src/shared/types.ts`; `approval?: Approval` on `ExecuteToolOptions` and on the options of `McpToolExecutor`. `onAct` is called just before the first step that can change anything.

- [ ] **Step 1: Write failing tests** using a fake `fetchImpl`/`lookupImpl` that count calls:

```ts
expect(effectOf({ kind: 'action' })).toBe('changes');
expect(effectOf({ kind: 'action', effect: 'reads' })).toBe('reads');
expect(effectOf({ kind: 'collection' })).toBe('reads');

for (const options of [{}, { dryRun: true }]) {
  const result = await executeTool({ blueprint, toolName: 'place_order', ...options });
  expect(result).toMatchObject({ ok: false, errorKind: 'needs_approval' });
}
expect(lookups).toBe(0);
```

  Also: a reading JSON tool that fails and whose `fallbackToolName` is a Changes tool does not run it; `checkSite(site, { full: true })` and `checkSiteHealth` on a site with one reading and one input-free Changes tool return `toolResults` naming only the reading tool; a `broken` site with only Changes tools stays `broken`; `POST …/tools` with `effect: 'reads'` keeps it; `POST …/invoke` with `dryRun: true` on a Changes tool answers 409.
- [ ] **Step 2:** Run `npx.cmd vitest run tests/action-requests.test.ts`. Expected: FAIL, `effectOf` missing.
- [ ] **Step 3: Implement the gate** in `executeToolInternal`, directly after the tool is found. Without `options.approval`, a Changes tool returns `needs_approval` with the error `"<name>" changes the site, so it needs the user's yes. Call it as a normal tool, not from code or a check.`
  - With an approval: `maxRetries` 0 and no DOM fallback. Non-action tools also run without healing and pagination, because both send further requests. Nested runs (source list, fallback) never inherit the approval.
  - Non-action tools call `onAct` just before their request. Action tools pass it on (Task 2).
- [ ] **Step 4:** Leave Changes tools out of `checkableTools` and `checkSiteHealth`. A site with nothing left to check keeps its status. Pass `approval` through both default executors. Map `needs_approval` to 409.
- [ ] **Step 5:** Add `effect: 'reads'` to `buildSpaActionBlueprint` in `tests/v3-pillars.test.ts`: its button only loads a list, and those tests cover repairs of reading actions.
- [ ] **Step 6:** Run `npx.cmd vitest run tests/action-requests.test.ts tests/v3-pillars.test.ts tests/site-growth.test.ts`. Expected: PASS.
- [ ] **Step 7:** Commit `feat(actions): refuse tools that change a site without a yes`.

### Task 2: One click, followed to its answer

**Files:**
- Create: `tests/helpers/orderSite.ts`
- Modify: `src/server/discovery/headlessBrowser.ts`, `src/server/discovery/actionRunner.ts`, `src/server/healing/actionExecutor.ts`
- Test: `tests/action-requests.test.ts`

**Interfaces:**
- Consumes: `Approval`
- Produces:
  - `startOrderSite(): Promise<{ url: string; orders: { note: string }[]; tool: ToolSpec; release(): void; close(): Promise<void> }>`. The page has a `note` box and a **Place order** button. `tool` is `place_order` (param `note`, a fill step and a click step). `POST /order` stores the order, sets a cookie, and answers 303 to `/thanks`, which shows `Thank you, <note>` only with that cookie. The path `/order?answer=` selects `307` (redirects once to `/order` with 307), `500`, or `never` (stores the order, then holds the answer until `release()`).
  - `PooledPageSession.settleNavigation(timeoutMs: number): Promise<number | undefined>`, which returns the status of the last main navigation
  - `RunActionToolOptions.approval?: Approval`

- [ ] **Step 1: Write failing tests** (skip when `getHeadlessEnvironmentStatus().ready` is false, as existing browser tests do):

```ts
const sent = await run({ note: 'Ada' });
expect(sent).toMatchObject({ ok: true, url: `${site.url}/thanks` });
expect((sent.data as { text: string }).text).toContain('Thank you, Ada');
expect(site.orders).toEqual([{ note: 'Ada' }]);
```

  Also: `307` ends on `/thanks` with exactly one stored order that kept its note; `500` gives `ok: false` with an error containing `HTTP 500`; `never` with a 3 s limit gives `ok: false` and exactly one order; a click step whose selector is gone but whose description matches the button gives exactly one order, and the tool is saved with the new selector; under `healPolicy: 'propose'` it gives `ok: true`, one order and a pending proposal; the same step on `/order?answer=500` saves no repair; when no button matches, `ok: false`, no order, and `onAct` called only for the fill; without the fill step, `onAct` is never called.
- [ ] **Step 2:** Run them. Expected: FAIL. The first ends on the form page, because the redirect after the click is dropped.
- [ ] **Step 3: Implement in `headlessBrowser.ts`.**
  - Count main navigations in flight in the route handler, and remember the last status.
  - Redirects with 307 or 308 of a non-GET main navigation continue inside the existing hop loop, so the body is kept. All others stay as today.
  - `settleNavigation`: wait 300 ms for a navigation to start, then until none is in flight; follow a pending redirect with `navigate`; wait for `domcontentloaded`. Past the limit, throw `The site did not answer in time`.
- [ ] **Step 4: Implement in `actionRunner.ts`.**
  - After each click, call `settleNavigation` with the remaining time, take over its status, and throw `The site answered with HTTP <status>` from 400 up.
  - Call `approval.onAct()` once, before the first `fill`, `select` or `click` and after its selector was found.
- [ ] **Step 5:** In `actionExecutor.ts`, a run with an approval whose steps all ran returns `ok: true` when its repair is only waiting to be approved. Add `text` to the result of tools without fields: the page's visible text, whitespace collapsed, at most 2,000 characters.
- [ ] **Step 6:** Run `npx.cmd vitest run tests/action-requests.test.ts tests/v3-pillars.test.ts tests/headless-spa.test.ts tests/proxies.test.ts`. Expected: PASS.
- [ ] **Step 7:** Commit `fix(actions): follow the redirect after a click`.

### Task 3: Request files

**Files:**
- Create: `src/server/requests/requestFiles.ts`
- Modify: `src/shared/types.ts`, `src/shared/requests.ts`
- Test: `tests/action-requests.test.ts`

**Interfaces:**
- Produces, in `src/shared/types.ts`:

```ts
type RequestState = 'waiting' | 'sending' | 'accepted' | 'unclear' | 'not_sent' | 'declined' | 'expired';
type AnswerPlace = 'studio' | 'ai_app';
interface ActionRequest {
  id: string; siteId: string; siteSlug: string; siteName: string;
  toolName: string; description: string; url: string;
  values: { name: string; value: string }[]; steps: string[];
  origin: string; createdAt: string; expiresAt: string; warning?: string;
  state: RequestState; answeredAt?: string; answeredIn?: AnswerPlace;
  finishedAt?: string; error?: string; note?: string; answerUrl?: string; data?: unknown;
}
```

- Produces, in `src/shared/requests.ts`: `REQUEST_LIMITS = { callMs: 45_000, expiresMs: 900_000, waitingPerSite: 5, repeatMs: 600_000, sendingMs: 120_000, kept: 200 }`; `isFinished(state: RequestState): boolean` (all but `waiting` and `sending`)
- Produces, in `requestFiles.ts`:

```ts
interface NewRequest extends Pick<ActionRequest, 'siteId' | 'siteSlug' | 'siteName' | 'toolName'
  | 'description' | 'url' | 'values' | 'steps' | 'origin' | 'warning'> {
  params: Record<string, unknown>; recipe: string;
}
type StoredRequest = ActionRequest & Pick<NewRequest, 'params' | 'recipe'>;
interface Outcome { state: 'accepted' | 'unclear' | 'not_sent'; error?: string; note?: string; answerUrl?: string; data?: unknown }
interface RequestFiles {
  create(request: NewRequest): Promise<StoredRequest>;
  get(id: string): Promise<StoredRequest | undefined>;
  list(): Promise<StoredRequest[]>;
  claim(id: string, answer: 'send' | 'decline', where: AnswerPlace): Promise<boolean>;
  finish(id: string, outcome: Outcome): Promise<void>;
  clearFinished(): Promise<void>;
}
createRequestFiles(dataDir: string, now?: () => number): RequestFiles
```

Layout: `<dataDir>/requests/<id>/` holds `request.json` and `result.json` (encrypted, written to a temporary name and renamed) and `claim.json` (plain: answer, place, time; written with flag `wx`). The state is worked out on reading and never stored:

| Files | State |
|---|---|
| request | `waiting`, or `expired` once past `expiresAt` |
| + claim `decline` | `declined` |
| + claim `send` | `sending`, or `unclear` after 2 minutes. An empty or unreadable claim counts as `send` at the file's modified time |
| + result | the result's state |

- [ ] **Step 1: Write failing tests** with a temporary folder and a settable clock:

```ts
const claims = await Promise.all([a.claim(id, 'send', 'studio'), b.claim(id, 'send', 'ai_app')]);
expect(claims.filter(Boolean)).toHaveLength(1);
```

  where `a` and `b` are two `createRequestFiles` on one folder. Also one test per table row; after 15 minutes `claim` returns false; `get('../sites')` and `get('12345')` return undefined; the note `MARKER-NOTE` appears in no file; one folder with a cut-off `request.json` leaves the others listed; the 201st request removes the oldest finished one and never a waiting or sending one; `clearFinished` keeps waiting and sending ones; a result written after the 2 minutes replaces `unclear`.
- [ ] **Step 2:** Run. Expected: FAIL, module missing.
- [ ] **Step 3: Implement.** The id is `crypto.randomInt(100_000, 1_000_000)`, reserved by a non-recursive `mkdir` and redrawn on `EEXIST`. Ids are checked against `/^\d{6}$/`. `list` is newest first.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(requests): keep requests as files written once`.

### Task 4: The request desk

**Files:**
- Create: `src/server/requests/requestDesk.ts`
- Modify: `src/shared/requests.ts`
- Test: `tests/action-requests.test.ts`

**Interfaces:**
- Consumes: `createRequestFiles`, `effectOf`, `McpToolExecutor` with `approval`, `startOrderSite`
- Produces:

```ts
class RequestError extends Error { constructor(readonly statusCode: 400 | 404 | 409 | 429, message: string) }
interface RequestDesk {
  propose(site: SiteBlueprint, toolName: string, params: Record<string, unknown>,
    from: { origin: string; checkUrl?: UrlCheck }): Promise<ActionRequest>;
  answer(id: string, answer: 'send' | 'decline', where: AnswerPlace): Promise<ActionRequest>;
  waitFor(id: string, ms: number): Promise<ActionRequest>;
  get(id: string): Promise<ActionRequest | undefined>;
  list(): Promise<ActionRequest[]>;
  clearFinished(): Promise<void>;
  watch(onChange: (request: ActionRequest) => void, everyMs?: number): () => void;
  idle(): Promise<void>;
}
createRequestDesk(options: { store: BlueprintStore; executeToolFn: McpToolExecutor; now?: () => number }): RequestDesk
requestMessage(request: ActionRequest): string
```

`requestMessage` texts, in `src/shared/requests.ts`:

| State | Text |
|---|---|
| waiting | `Nothing has been sent. The user must open unlatch and answer request <id> there. Then call check_request.` |
| sending | `The user said yes and it is being sent. Call check_request for the result.` |
| accepted | `Sent. All steps ran. See the answer for what the site said.` |
| unclear | `It may or may not have worked. Do not send it again. Ask the user to check the site first.` |
| not_sent | `Nothing was sent: <error>` |
| declined | `The user said no. Nothing was sent.` |
| expired | `Nobody answered within 15 minutes. Nothing was sent.` |

- [ ] **Step 1: Write failing tests for `propose`** with a fake executor. It stores without calling the executor. `values` lists every declared input that will be sent, defaults included, and `params` equals exactly those. Inputs the tool does not declare are dropped. A missing required input gives 400 `Missing: note`; a wrong type gives 400 `"amount" must be a number`. `steps` reads `Fill note with "Ada"` and `Click Place order` (the step's description, else its selector; fixed values are shown). The 6th waiting request gives 429. Two parallel calls with the same values return the same id, and so does a call while that request is being sent. After an accepted or unclear one with the same values within 10 minutes, `warning` is `The same values were sent at <HH:MM>. Result: accepted.` A throwing `checkUrl` rejects, and nothing is stored.
- [ ] **Step 2: Write failing tests for `answer` and sending:**

```ts
const answers = await Promise.allSettled([one.answer(id, 'send', 'studio'), two.answer(id, 'send', 'ai_app')]);
await Promise.all([one.idle(), two.idle()]);
expect(answers.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
expect(site.orders).toEqual([{ note: 'Ada' }]);
expect(await one.get(id)).toMatchObject({ state: 'accepted', answerUrl: `${site.url}/thanks` });
```

  with two desks on one data folder and the real executor. Also: `decline` sends nothing; an unknown id gives 404; answering an expired or answered request gives 409; with the fake executor, a failure or throw before `onAct` gives `not_sent` and after it `unclear`; editing the tool's steps, address or inputs, switching its branch off, or deleting the site after `propose` gives `not_sent` with `The tool changed after you were asked` or `The tool no longer exists`; `/order?answer=never` gives `unclear` and one order; a run that found a moved button is `accepted` with the `note`.
- [ ] **Step 3:** Run. Expected: FAIL, module missing.
- [ ] **Step 4: Implement.**
  - `recipe` is the SHA-256 of the tool's `method`, `urlTemplate`, `requestBodyTemplate`, `actionSteps` and `params`.
  - `answer` claims, starts sending in the background and returns the new state. Sending loads the site again, takes the tool from `liveTools`, compares `recipe`, and stores `hideInResult(site, result)`'s `url`, `data` and `error`. `note` comes from the run's repair, saved or proposed: `Used "<after>" because "<before>" was gone.`
  - `propose` runs one at a time per desk, so parallel calls see each other.
  - `waitFor` polls every 250 ms and returns once `isFinished`, or at the deadline. `watch` (default 1,000 ms, unref'd) reports a request when first seen waiting and on every change, and does not read finished ones again. `idle` waits for sends in progress.
- [ ] **Step 5:** Run `npx.cmd vitest run tests/action-requests.test.ts`. Expected: PASS.
- [ ] **Step 6:** Commit `feat(requests): send only what the user approved, once`.

### Task 5: REST, app and command line

**Files:**
- Create: `src/server/requests/requestRouter.ts`
- Modify: `src/server/app.ts`, `src/server/routes/apiRouter.ts`, `src/cli/index.ts` (`invoke`), `src/shared/types.ts` (`StudioEventType`)
- Test: `tests/action-requests.test.ts`

**Interfaces:**
- Consumes: `RequestDesk`, `RequestError`, `requestMessage`
- Produces:
  - `GET /api/requests` → `{ requests: ActionRequest[] }`; `GET /api/requests/:id` → `{ request, message }`; `POST /api/requests/:id/send` and `/decline` → 202 `{ request, message }`; `DELETE /api/requests` → 204, clearing finished ones
  - `UnlatchApp.requests: RequestDesk`; `ApiRouterDeps.requests: RequestDesk`; `CreateAppOptions.onRequestWaiting?: (request: ActionRequest) => void`
  - Events `request_waiting` and `request_updated` with `data: { requestId, state }`
  - Both invoke routes answer 202 `{ request, message, statusUrl: '/api/requests/<id>' }` for a Changes tool, except that `dryRun: true` still gives Task 1's 409; `origin` is `REST` under `/api/v1` and `Studio` otherwise

- [ ] **Step 1: Write failing tests** over HTTP: invoking gives 202 and no order; after `send`, polling `statusUrl` reaches `accepted` with one order; `send` with `Origin: https://evil.example` gives 403 and no order, and with an API token set and none sent, 401; a request written by a second desk on the same folder, as from a stdio process, produces one `request_waiting` event and one `onRequestWaiting` call; `RequestError` maps to its status code.
- [ ] **Step 2:** Run. Expected: FAIL with 409 from the gate.
- [ ] **Step 3: Implement.** `createApp` builds the desk and starts `watch`; `close()` stops it and awaits `idle()`. Mount the router at `/api/requests` behind the auth middleware, before `/api`.
- [ ] **Step 4:** `unlatch invoke` on a Changes tool proposes with origin `Command line`, prints `requestMessage` to stderr, waits up to 45 seconds and prints the request as JSON. Exit code 0 only for `accepted`. With `--dry-run` it prints the refusal. Test the command with the order site and an answer given through a second desk.
- [ ] **Step 5:** Run `npx.cmd vitest run tests/action-requests.test.ts tests/api-and-openapi.test.ts tests/security-and-openrouter.test.ts tests/packaging-and-cli.test.ts`. Expected: PASS.
- [ ] **Step 6:** Commit `feat(requests): answer requests over the local API`.

### Task 6: AI apps

**Files:**
- Modify: `src/server/mcp/mcpServerFactory.ts`, `src/server/mcp/httpTransport.ts`, `src/server/mcp/stdioRunner.ts`, `src/server/growth/robotsPolicy.ts`, `src/server/app.ts`
- Test: `tests/action-requests.test.ts`, `tests/mcp-protocol.test.ts`

**Interfaces:**
- Consumes: `RequestDesk`, `requestMessage`
- Produces:
  - `McpServerFactoryOptions.requests?: RequestDesk`, `callMs?: number` (default `REQUEST_LIMITS.callMs`); `RunStdioMcpOptions` unchanged
  - `urlCheckFor(site, toolName, store, readRules?): Promise<{ site: SiteBlueprint; checkUrl?: UrlCheck }>` in `robotsPolicy.ts`, taken out of `respectingRobots`, which now uses it
  - The tool `check_request` with the required string `request`; answer shape `{ ok, request, state, message, note?, url?, data? }`, `ok` false only for `unclear` and `not_sent`

- [ ] **Step 1: Write failing tests** with an in-memory client and `callMs: 300`: `listTools` gives `readOnlyHint: true` for a reading tool and `{ readOnlyHint: false, destructiveHint: true, idempotentHint: false }` for a Changes tool, and relabelling updates the hints; calling `place_order` returns state `waiting` with no order; after `desk.answer`, `check_request` returns `accepted` and the page text; `check_request` with another site's number returns `not_found`; `check_request` is listed only while a Changes tool is live; with robots.txt respected and `/order` disallowed, the call fails and stores nothing; a `/thanks` page that repeats a saved header value shows `[hidden header]`; in Code Mode, `site.place_order()` fails with the gate's text while `place_order` is listed as a normal tool.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement.** `runSiteTool` branches on `effectOf` before executing: propose, `waitFor` the time left of `callMs` counted from the start of the call, then answer. `origin` is `server.server.getClientVersion()?.name ?? 'MCP over HTTP'`. All answers pass through `hideHeaders`. Hints are part of the signature `syncSiteTools` compares.
- [ ] **Step 4:** Add one test through a real stdio process: the call returns `waiting`, a desk in the test process answers `send`, and `check_request` in the stdio process reports `accepted`.
- [ ] **Step 5:** Run `npx.cmd vitest run tests/action-requests.test.ts tests/mcp-protocol.test.ts tests/qol-and-codemode.test.ts tests/site-growth.test.ts`. Expected: PASS.
- [ ] **Step 6:** Commit `feat(mcp): hand changing calls to the user first`.

### Task 7: The optional question in the AI app

**Files:**
- Create: `src/server/mcp/askInApp.ts`
- Modify: `src/shared/types.ts` and `src/shared/schemas.ts` (settings), `src/server/store/blueprintStore.ts` (`UpdateSettingsPatch`, `updateSettings`), `src/server/mcp/mcpServerFactory.ts`, `src/server/mcp/stdioRunner.ts`
- Test: `tests/action-requests.test.ts`

**Interfaces:**
- Produces: `AppSettings.answerInAiApp?: boolean`; `McpServerFactoryOptions.local?: boolean`, set only by `runStdioMcp`; `askInApp(server: McpServer, request: ActionRequest, desk: RequestDesk, options: { timeoutMs: number; signal: AbortSignal }): Promise<void>`

- [ ] **Step 1: Write failing tests** with an in-memory client that supports questions (`capabilities: { elicitation: {} }`) and records them:

| Case | Expected |
|---|---|
| Setting off (default), or `local` unset | No question reaches the client |
| Client without the capability | `waiting`, no error |
| Client accepts | One order, `answeredIn: 'ai_app'` |
| Client declines | `declined`, no order |
| Client cancels, or its handler throws | Still `waiting`; Studio can still send |
| Studio answers first | The client's question is cancelled; one order |
| No answer within `callMs` | The question is cancelled; a late accept sends nothing |

  The question's text contains the site name, tool, page address, each value and the warning.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement** with `server.server.elicitInput({ message, requestedSchema: { type: 'object', properties: {} } }, { timeout, signal })`. Accept calls `desk.answer(id, 'send', 'ai_app')`, decline calls it with `'decline'`, anything else is ignored. A 409 from an earlier answer is ignored. `runSiteTool` aborts the signal as soon as `waitFor` returns or the request leaves `waiting`. After a yes, the call keeps waiting for the result within `callMs`.
- [ ] **Step 4:** Run `npx.cmd vitest run tests/action-requests.test.ts tests/api-and-openapi.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(mcp): let the user answer in their AI app if they choose to`.

### Task 8: Studio

**Files:**
- Create: `src/web/components/RequestCard.tsx`, `src/web/components/RequestsPanel.tsx`
- Modify: `src/web/api/client.ts`, `src/web/App.tsx`, `src/web/components/Sidebar.tsx`, `CommandPalette.tsx`, `ToolPlayground.tsx`, `BlueprintInspector.tsx`, `SettingsPanel.tsx`, `ui.tsx` (`ToolModeBadges`)
- Test: `tests/ui-e2e.test.ts`

**Interfaces:**
- Consumes: the routes and events of Task 5, `effectOf`, `requestMessage`, `isFinished`
- Produces: `StudioTab` gains `'requests'`; `api.listRequests()`, `api.getRequest(id)`, `api.answerRequest(id, 'send' | 'decline')`, `api.clearRequests()`; `api.invokeTool` returns `ExecutionResult | { request: ActionRequest }`

```
Requests (1)
┌ Lamp shop · place_order            asked by Claude, 14:02
│ https://lamps.example/order
│ note     Ada
│ Steps    Fill note with "Ada" · Click Place order
│ ⚠ The same values were sent at 13:58. Result: accepted.
│                              [Don't send]  [Send]
└
Log                                              [Clear log]
14:02  Lamp shop · place_order   Accepted   answered in Studio
```

- [ ] **Step 1: Write a failing browser test** against the order site: opening a Changes tool in the Playground creates no request; running `place_order` there opens the question with `Ada` and stores no order; **Don't send** closes it with no order; running again and choosing **Send** shows `Thank you, Ada` and one order; a request made over `/api/v1` raises the number on the **Requests** tab while the Blueprint tab is open; the log shows both; **Clear log** empties it; the tool shows **Changes** in the Blueprint tab, and choosing **Reads** asks for confirmation first; the Settings box is unticked at first, and is still ticked after saving and reloading.
- [ ] **Step 2:** Run `npx.cmd vitest run tests/ui-e2e.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `RequestCard` shows one request with its `note`, refreshes on `request_updated`, and is used by the panel and by a `Modal` in the Playground. **Send** is not focused when it opens.
  - The Playground's automatic runs skip every Changes tool, not only kind `action`.
  - `App` loads the requests at start, after reconnecting and on both events. A `request_waiting` toast has the action **Open**.
  - Each tool in the Blueprint tab gets a select **What it does**: `Reads`, `Changes the site`. Confirmation text: `unlatch will run "<name>" without asking you, including in scheduled checks.`
  - Settings box: **Also let me answer in my AI app**, with the text `Works with apps that support questions and run unlatch locally. No picture is shown there, and unlatch cannot tell whether you or the app answered.`
  - The panel shows the known limit in one line: `An agent that can run commands on this computer could answer these requests itself.`
- [ ] **Step 4:** Run the test and `npm.cmd run typecheck`. Expected: PASS, 0 errors.
- [ ] **Step 5:** Commit `feat(studio): show what is about to be sent`.

### Task 9: Desktop notification

**Files:**
- Modify: `desktop/src/main.ts`, `desktop/src/preload.ts`, `src/web/App.tsx`

**Interfaces:**
- Consumes: `CreateAppOptions.onRequestWaiting`
- Produces: `window.unlatchDesktop.onOpenRequests(listener: () => void): void`

- [ ] **Step 1: Implement.** `startBackend` passes `onRequestWaiting`, which shows an Electron `Notification` titled `<site> is waiting for your answer` with the tool's name as text and no values, since notifications can show on a locked screen. A click calls `showWindow()` and sends `open-requests`; `App` then opens the Requests tab.
- [ ] **Step 2:** Run `npm.cmd run build` and `npm.cmd --prefix desktop run build`. Expected: 0 errors.
- [ ] **Step 3:** Start it with `npm.cmd run desktop:dev`, a temporary `UNLATCH_DATA_DIR` and the order site. Close the window, invoke `place_order` over `/api/v1`, click the notification. Expected: the window opens on Requests. Report this as not checked if the desktop app cannot be started.
- [ ] **Step 4:** Commit `feat(desktop): notify when a request is waiting`.

### Task 10: Exports, OpenAPI and documentation

**Files:**
- Modify: `src/server/export/portableExporter.ts` (`buildPortableExportBundle`, `buildExportReadme`), `src/server/openapi/generator.ts`, `README.md`, `AGENTS.md`, `map/processes/execute-and-heal.md`, `map/processes/serve-mcp-and-api.md`, `map/objects/runtime/action-runner.md`, `map/objects/runtime/app-settings.md`, `map/effects/CONTEXT.md`
- Create: `map/objects/runtime/action-request.md`
- Test: `tests/export-parity.test.ts`, `tests/api-and-openapi.test.ts`

- [ ] **Step 1: Write failing tests.** An export of a site with one reading and one Changes tool has only the reading tool in `blueprint.json`, and its README has a section `## Left Out` naming the other. The OpenAPI entry of a Changes tool has `x-unlatch-effect: changes` and a `202` answer with `request`, `message` and `statusUrl`, and no `200`.
- [ ] **Step 2:** Run both files. Expected: FAIL.
- [ ] **Step 3: Implement**, then run again. Expected: PASS.
- [ ] **Step 4: Document.** The README gains a section on asking first: what asks, where to answer, the optional box, and the known limit including that `UNLATCH_API_TOKEN` does not prevent it. Add the card, update the changed cards and `path:line` citations, then run `python -I map/_tools/index.py map/objects/runtime map/processes` and `python -I map/_tools/links.py .`. Expected: `0 broken`.
- [ ] **Step 5:** Run `npm.cmd run typecheck`, `npm.cmd run build` and `npm.cmd test`. Expected: 0 errors, all tests pass.
- [ ] **Step 6:** Commit `docs: describe asking first; leave changing tools out of exports`.
