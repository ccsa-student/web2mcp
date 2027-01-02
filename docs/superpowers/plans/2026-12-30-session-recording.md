# Session Recording: Spec and Plan
Some sites only show their data after you log in, or load it with scripts, so following links finds little. With this feature you press **Record**, a normal browser window opens, and you use the site as usual. unlatch watches which data addresses the site itself calls, sorts them into patterns (`/api/items/1` and `/api/items/2` become `/api/items/{id}`) and lists them as suggestions. Nothing you did is repeated, what you typed and what the site answered is not saved, and an address becomes a tool only when you press Add.

Built on plan 1 (`2026-12-30-published-sources.md`): same `source`, `params` and `description` fields, same `from-api` route, same Suggested APIs list.

## Shared with feature 3: the grouping interface
`src/server/discovery/apiPatterns.ts` is pure: no requests, no browser, no answers needed.

```ts
export interface ApiCall { method: string; url: string; operation?: string; shape?: string }
export interface ApiPattern<T extends ApiCall = ApiCall> { method: string; url: string; operation?: string; calls: T[] }

export function groupApiCalls<T extends ApiCall>(calls: T[]): ApiPattern<T>[];
export function describePattern(pattern: ApiPattern): Pick<CapturedApiEndpoint, 'url' | 'method' | 'params' | 'queryParams' | 'leftOut'>;
export function addSuggestions(site: SiteBlueprint, found: CapturedApiEndpoint[]): { site: SiteBlueprint; added: number; alreadyKnown: number; notKept: number };
export function apiShape(url: string): string;
export function coversApi(known: ApiCall, api: ApiCall): boolean;
export function isWriteLike(url: string): boolean;
export function isReadOnlyQuery(document: string): boolean;
```

- `url` is absolute. A path segment may already contain a placeholder with any name (`/items/{x}`, `/items/{x}.json`); feature 3 passes script templates this way. `ApiPattern.url` has no query, except a kept `action=` value (see Merging).
- `operation` is the GraphQL operation name. `shape` is a text that is equal for calls whose answers look alike. Without it only the address rules apply.
- `apiShape` is what plan 3 asks for: origin plus path with every placeholder and every segment the address rules mask as `{}`, without the query. Same shape, method and operation means same pattern, unless rule 3 of Merging joins more. Feature 3 may use it alone; only the full grouping needs `groupApiCalls`.
- If feature 3 groups, it calls `groupApiCalls`, drops `isWriteLike` ones, turns the rest into entries with `describePattern` plus `source: 'script'`, `statusCode: 0`, `contentType: 'application/json'`, and stores them with `addSuggestions`.
- `addSuggestions` handles entries of one `source` at a time, skips what `coversApi` says is known, and keeps plan 1's 40 per source, most-seen first (callers pass them in that order). Existing entries always stay.

## What existing programs do
| Program | What it does | We take | We leave out, and why |
|---|---|---|---|
| mitmproxy2swagger ([readme](https://github.com/alufers/mitmproxy2swagger#readme), [source](https://github.com/alufers/mitmproxy2swagger/blob/master/mitmproxy2swagger/mitmproxy2swagger.py)) | Pass 1 lists every path seen, marked `ignore:`, with whole-number parts suggested as `{id}`. A person edits the list. Pass 2 describes only the chosen paths. The first matching template wins, existing entries are never overwritten, and examples and headers are off by default because they can hold passwords | Suggest first, use after a choice; numbers as `{id}`; known entries win; no examples | A proxy and its certificate, editing a text file, whole numbers as the only sign of an ID |
| Playwright [codegen](https://playwright.dev/docs/codegen) and [`open --save-har`](https://playwright.dev/docs/mock) ([source](https://github.com/microsoft/playwright/blob/v1.50.0/packages/playwright-core/src/cli/program.ts)) | Opens a visible window, optionally with a saved login; closing the last page ends the recording, and the login is read before the browser quits; blocks service workers so that no call is missed | All of that | HAR files: they put cookies, headers and answers on disk |

Checked with the installed playwright-core 1.66 (headless, local page): after the last page closes, the login can still be read; `requestfinished` fires only when an answer is complete, so endless streams never appear; its size is known before reading it; a redirect is not passed to the route handler a second time.

All code is our own. No new dependency.

## Behaviour

### The window
- **Start:** Record in the Map tab. unlatch opens a separate browser with an empty profile, loads the site's saved login from the vault if there is one, and opens the site's address. The user's everyday browser is not touched.
- **Shared with CLI `login`:** finding and launching the browser and opening the page move into `openVisibleBrowser`. `login` keeps its behaviour (Enter saves).
- **End:** Stop in Studio, closing the last window, 30 minutes, or unlatch shutting down. All four keep what was found. If the browser crashes, the finds are kept but the login cannot be offered.
- **Second start:** one recording at a time per unlatch process. Another start, from any tab or site, gets 409 "Already recording shop. Stop that recording first." The next successful start clears the previous result.
- **Refused before opening anything**, each 409 with its reason: playwright-core or a browser is missing; Linux without `DISPLAY` and `WAYLAND_DISPLAY`; Studio is open on another computer ("Open Studio on the computer that runs unlatch", because the window would open there). A failed launch is also 409 with the browser's message.
- **Site deleted while recording:** the window closes and nothing is saved.

### What is recorded
Checked in this order for every finished request of all tabs and pop-ups. The answer is read only at the end.

| # | Request | Result |
|---|---|---|
| 1 | Not `fetch`/`xhr` (pages, images, fonts, beacons, web sockets, event streams) | Ignored |
| 2 | Another host | Only the host name and a count are kept, 10 hosts at most |
| 3 | Tracking: `ANALYTICS_OR_STATIC_PATTERNS`, or a whole path segment `collect beacon telemetry analytics track tracking metrics pixel rum log logs ads` | Ignored |
| 4 | Login: a segment equal to or starting (then `-`, `_` or `.`) with `login log-in signin sign-in signup sign-up register logout signout sign-out auth oauth oauth2 sso saml openid token session sessions password otp mfa 2fa csrf captcha` | Dropped unread; a POST marks "a login may have happened" |
| 5 | Any method but GET, unless a POST whose JSON body is GraphQL | Not used: "may change data". Body not kept |
| 6 | GraphQL that is not clearly a query, has no query text, is over 16 KB, or has text or a number of 7+ digits written into the query | Not used, with that reason |
| 7 | `isWriteLike(url)` | Not used: "may change data" |
| 8 | Status not 2xx, or not JSON | Ignored |
| 9 | Answer over 2 MB | Not used: "answer too large" |
| 10 | Answer holds a login token, or is keyed by data (see Private data) | Not used, with that reason |

- **Recorded hosts:** the site's own host, its subdomains after removing a leading `www.` (`api.shop.example` for `www.shop.example`), and hosts the user named. This is plan 1's sister-host exception: the host is shown and nothing is called before Add. For any other host the result offers "Record again with api.other.example"; at most 3 such hosts, exact names.
- **"Not used"** is shown after the recording as method, pattern and reason (50 at most). It lives in memory only and never enters the site, so nothing can turn it into a tool.
- `isWriteLike`: `isActionLink(url)`, or a path segment or kept `action=` value whose first word (camelCase split) is one of `add create update edit save set delete remove cancel send submit publish purchase buy pay subscribe unsubscribe follow unfollow like unlike enable disable reset revoke approve reject upload import start stop restart run execute trigger invite mark toggle increment`.
- `isReadOnlyQuery`: after removing strings and `#` comments, the text outside all braces starts with `query`, `fragment` or `{` and contains neither `mutation` nor `subscription`.

### Private data
Nothing seen is written to disk or a log. Kept in memory until the recording ends: address, GraphQL query text and variables, and for the answer only field names, list position and count. The answer itself is dropped once read. At the end this becomes suggestions by these rules:

| Part | Stored | Never stored |
|---|---|---|
| Path | Fixed words. An ID as an example value only if it has at most 10 digits, or is a UUID or 24 hex characters, and does not follow a people word | Any other placeholder's value: the user types an example before adding |
| Query and top-level GraphQL variables | The name. The value only for `true`/`false`, whole numbers up to 6 digits under a name that is not about a person, and words of up to 20 letters, `-` or `_` under `sort sort_by order order_by direction dir lang language locale currency format view include expand fields` | Everything else, search words included |
| Names holding a secret | The name, in `leftOut` | The value, and the parameter itself |
| Request headers | Names only, in `leftOut`, without the usual browser ones (`accept*`, `user-agent`, `sec-*`, `referer`, `origin`, `host`, `cookie`, `content-*`, `connection`, `cache-control`, `pragma`, `priority`, `dnt`, `if-*`) | All values |
| Answer | Field names, list position, count | All values |

- **People words**, whole segments: `user users u account accounts customer customers member members profile profiles person people patient patients employee employees contact contacts friend friends follower followers`. The segment after one is always a placeholder unless it is `me self current search list count settings preferences orders notifications addresses avatar details history cart wishlist favorites favourites permissions roles`. A segment containing `@` or `%40` is a placeholder anywhere.
- **Names about a person** contain one of the words `email phone tel mobile name user username customer account member patient person address street city zip postal postcode lat latitude lng lon longitude birth birthday dob age gender iban card code`.
- **Secret names** contain `password passwd pwd secret token auth authorization apikey jwt sid session csrf xsrf otp pin signature sig hmac credential cvv cvc ssn`, or `api`/`access` next to `key`. Words are compared whole after splitting, so `author` and `keyword` are safe. Paging names (`CURSOR_PARAM_NAMES`, `CURSOR_RESPONSE_KEYS`) are not secrets; their value is dropped.
- **Ignored query names:** the tracking keys of `canonicalUrl`, and `_ t ts timestamp cb cachebuster nocache rand random`.
- An answer *holds a login token* if a secret name has a text of 8+ characters. It is *keyed by data* if a field name contains `@` or a space, or looks like an ID. Both look 4 levels deep, at the first 3 items of each list.
- GraphQL `extensions` are dropped. A value inside a nested variable that may not be stored makes the operation "not used", since there is no input for it.
- **After adding:** a recorded API's `sampleItems` and its tool's `fingerprint.sampleValues` stay empty, because the test answer may be the user's own data. The typed example is saved with the tool; the row says so.

### Merging
Two calls are the same pattern when method, host, path pattern and GraphQL operation are equal. Query names do not matter: they are collected.

1. **Placeholders by form:** a segment (without `.json`) that `linkPatterns.ts` calls an ID, 16+ hex characters, 16+ letters and digits mixed, or a placeholder already. `v1` stays.
2. **By people words and `@`**, as above.
3. **By answer:** at any position but the first, 3 or more different values with the same method, host, length, preceding pattern and `shape` become one placeholder. `/api/products/red-shoe`, `/blue-hat` and `/cap` merge; `/api/users`, `/api/orders` and `/api/items` do not. The "5 siblings" rule of `groupLinks` is not used, since it would merge exactly those.
4. Names are `{id}`, `{id2}`, `{id3}` from the left.
5. A query name `action`, `method`, `op`, `operation`, `cmd` or `do` with a word as value is part of the pattern and stays in the address, for sites that send everything to one address.

- **Parameters:** a placeholder is a required `path` parameter. A query name is optional; if its value was not stored and every call had it, it is required. Kept query values stay in `url`, taken from the first call. A top-level variable whose value was not stored is a required `variable` parameter of the seen type. A query parameter that clashes with a placeholder gets `_2`, with the original in `queryParamName`.
- **GraphQL** calls to one address are told apart by operation name. A query without a name takes its first top-level field. The first query text seen for a name is kept.
- **Already known:** `coversApi(known, api)` needs the same method, host and operation and equal segments, where a placeholder in `known` fits anything and a fixed word in `known` fits only itself. So a published `/pets/{pet_id}` covers a recorded `/pets/{id}`, but a discovered `/pets/1` does not. Covered ones are counted as "already known" and not added.

### Login
- **During recording** the user may log in, also through another site's login page. Those pages work but are not recorded.
- **Asked, never saved by itself:** when a login request was seen, or a cookie scripts cannot read (`HttpOnly`) for the recorded hosts is new or changed, the result shows "Save this window's login for shop.example? It replaces the one saved now." Save writes to the session vault only the cookies valid for the site's host and the local storage of recorded hosts. Discard, 10 minutes, the next start or a shutdown forget it. The change matters too when a login was already saved: some sites retire the old cookie once it is used.
- **Tools afterwards** work as today: `executeJsonApiTool` adds the vault's cookie for the site's own origin, and 401 or 403 becomes "Session expired". New: adding an API sends the same cookie, otherwise the test would fail where the tool would work.
- **Limits, told to the user:** cookies go only to the site's own origin, so a private API on a sister host fails when added. Tokens that pages put into an `Authorization` header are not saved; the row names the header and points to the site's Headers setting. Some login providers refuse automated browsers, as with `unlatch login`.

### When unlatch itself sends a request
1. **During and after a recording: never.** Only the window sends requests, because of what the user does in it.
2. **Add as tool:** one request, the GET or GraphQL query of that row with the shown example values. No retry. The route refuses a recorded entry that is not a GET or read-only query.
3. **As a tool:** when someone runs it or a health check does, as for every tool.

Two places that already repeat POST calls get the same rule: endpoint rediscovery and first discovery skip GraphQL for which `isReadOnlyQuery` is false. They also skip any other POST whose address `isWriteLike`. Other POSTs are still repeated, as today, because existing search tools depend on it.

## What the user sees
```
shop.example                                   [Record]  [Check published files]
┌ Recording 04:12 · 31 calls · 6 APIs · stops by itself at 15:30        [Stop] ┐
└ Use the site in the window that opened. Nothing you do there is repeated.     ┘

Recording finished: 5 new, 1 already known
  Save this window's login for shop.example?              [Save login] [Discard]
  Not used (2)   POST /api/orders           may change data
                 GET  /api/users/{id}/key   answers contain a login token
  Other hosts    api.partner.example (12)            [Record again with this host]

Suggested APIs (5)
  Recorded  GET  /api/orders/{id}   id [ 88123 ]                [Add as tool] [x]
  Recorded  POST /graphql · SearchItems   text [        ]       [Add as tool] [x]
            Also sent authorization (not saved). If adding fails, set it under Headers.
```

- Record on a site with a saved login says "The window opens signed in with the saved login".
- With no finds: "No usable APIs seen. The site may build its pages on the server; use Grow instead."
- `[x]` deletes a suggestion of any source. Plan 3's Dismiss can later replace it for published and script entries, but recorded ones must stay deletable, since an address may hold something private.

## Data changes
- `CapturedApiEndpoint.leftOut?: string[]`: names only, 10 at most. `params` may now also hold `in: 'variable'`. The identity of an entry is `method` + `url` + `graphqlOperationName`.
- In `types.ts`, never stored:
```ts
export interface RecordingStatus {
  state: 'recording' | 'finished'; startedAt: string; endsAt: string;
  endedBy?: 'studio' | 'window' | 'time' | 'crash' | 'shutdown';
  calls: number; apis: number; added: number; alreadyKnown: number; notKept: number;
  unused: { method: string; path: string; reason: string }[];
  otherHosts: { host: string; calls: number }[];
  askAboutLogin: boolean;
}
```

## Limits
| What | Limit |
|---|---|
| Recordings at once / length / login question | 1 / 30 min / 10 min |
| Calls counted / answers read | 2,000 / 500, each distinct address and operation once |
| Answer / GraphQL body | 2 MB / 16 KB |
| Suggestions per site | 40 recorded |
| Extra hosts / waiting for open answers at the end | 3 / 2 s |

## Safety
- Every address the window requests is checked with `assertSafeResolvedUrl` (result kept per host) and private ones are blocked. A redirect *inside* the window is not checked again by the route handler; this is accepted, because it is the user's own browser and only answers from recorded hosts are read. Requests unlatch sends keep the full redirect check.
- Routes sit behind the existing token, origin and host checks, and starting needs a loopback connection. There is no MCP tool, `v1` route or CLI command for recording. Suggestions stay out of the MCP `spec` resource and exports (plan 1).
- Service workers are blocked in the window, otherwise calls could pass unseen. A few sites lose offline features.

## Approaches considered
| Approach | Trade-off |
|---|---|
| **Own window, only cleaned patterns kept (chosen)** | Works with logins and scripts; a separate window to log into |
| Import a HAR file or a proxy capture | Uses the everyday browser; a file full of passwords, and more steps |
| Browser extension | Most natural; a second product to build, publish and review |

## Left out
Recording clicks as `action` tools, form posts and other non-GraphQL POST searches, GraphQL over GET or by stored hash, binary formats, HAR import, a CLI command, recording several sites at once.

## Calls made
- Values that could be personal are not even offered as prefilled examples, since that would send them through the REST API.
- A known pattern covers every fitting address, so a published `/items/{id}` also swallows a recorded `/items/featured`.
- A name after a word that is not in the people list (`/api/doctors/jane-doe`), seen fewer than 3 times, is stored as a fixed word. The user sees it in the list and can remove it.
- A later repair may store sample values of a recorded tool, as for every tool today.
- Recording ignores `robots.txt`: a person is browsing. Plan 1's note still shows on the row.

## Open for the user
1. Save an `Authorization` token the page sends, together with the login? Default: no. Such tokens often expire within the hour.
2. Send the saved login to a sister host such as `api.shop.example`? Default: no, as today.
3. Is 30 minutes the right limit? Default: yes.

---

# Implementation plan
**Constraints:** those of plan 1 (no comments, no new dependency, PowerShell 5.1, local servers only, build before the `dist/` tests, one known `pillar3-ux` failure). Plan 1 must be built. Find places by name, not line. Tests run the window headless; no test opens a visible one.

## Review focus
1. A login form, a search for a private word and an order page in one recording: none of those values in any file outside `sessions/`, in a log or in an API answer. (Tasks 1, 2)
2. A GraphQL document holding a query and a mutation, or a query with a field called `mutationLog`. (Task 1)
3. The user closes the window while an answer is still loading: finds are saved once, the login is offered, nothing hangs. (Task 2)
4. Stop, window close and the time limit at the same moment: one result, one revision. (Task 2)
5. Two GraphQL operations at one address: both listed, each added and marked as added on its own. (Tasks 2, 3)

## Task 1: Patterns and cleaning
**Files**
- Create: `src/server/discovery/apiPatterns.ts`, `src/server/discovery/recordedCall.ts`, `tests/session-recording.test.ts`
- Modify: `src/server/growth/linkPatterns.ts` (export `isIdSegment(segment: string): boolean` from its `ID` test); `src/server/discovery/headlessBrowser.ts` (export `shouldIgnoreCapturedUrl`, `isJsonContentType`, `analyzeJsonPayload`); `src/server/discovery/apiPromoter.ts` (export `CURSOR_PARAM_NAMES`, `CURSOR_RESPONSE_KEYS`); `src/shared/{types,schemas}.ts`

**Interfaces**
- `apiPatterns.ts` as given at the top. Placeholders must survive: join strings, never return `new URL().href` of a pattern (it encodes braces).
- `recordedCall.ts`, pure:
```ts
export interface SeenCall { method: string; url: string; resourceType: string; status: number; contentType: string; headers: Record<string, string>; body?: string }
export interface RecordedCall extends ApiCall { statusCode: number; contentType: string; sentNames: string[]; document?: string; variables?: Record<string, unknown>; itemsJsonPath?: string; itemCount?: number; sampleKeys?: string[] }
export type Verdict = { kind: 'ignored' | 'login' | 'api' } | { kind: 'otherHost'; host: string } | { kind: 'unused'; reason: string };
export function isRecordedHost(url: string, siteUrl: string, extraHosts: string[]): boolean;
export function judgeCall(call: SeenCall, siteUrl: string, extraHosts: string[]): Verdict;
export function summarizeCall(call: SeenCall, answer: unknown): RecordedCall | { unused: string };
export function toSuggestion(pattern: ApiPattern<RecordedCall>): CapturedApiEndpoint | { unused: string };
```

- `judgeCall` covers rows 1 to 8 of the table, `summarizeCall` row 10. `shape` is `JSON.stringify([itemsJsonPath ?? '$', ...sampleKeys sorted])` when there are 3+ keys, else undefined.
- `toSuggestion`: `source: 'recorded'`, no `sampleItems`, no `requestHeaders`. `itemsJsonPath` follows plan 1's rule: `'$'` for an answer without a list, or when the path ends in a placeholder and the list is not under a `PREFERRED_COLLECTION_KEYS` name. For GraphQL: `requestBody` holds `query`, `operationName` if sent, and only stored variables; `isGraphql`, `graphqlOperationName`, `graphqlVariables` as today. Paging variables stay as `null` so that paging is still recognised.

- [ ] **Step 1: failing tests**, `const B = 'https://shop.test'`
  - `merges numbered addresses`: `/api/items/1` and `/2?x=1` give one pattern `${B}/api/items/{id}` with 2 calls; `/api/v1/shops/3/items/4.json` gives `/api/v1/shops/{id}/items/{id2}.json`.
  - `names a shape`: `apiShape` gives `${B}/api/items/{}` for `/api/items/7?x=1` and for `/api/items/{itemId}`.
  - `merges names only when answers look alike`: three `/api/products/<name>` with one shape give one pattern; two give two; three without `shape` give three; `/api/users`, `/orders`, `/items`, `/stats`, `/tags` with different shapes stay five.
  - `accepts placeholders from scripts`: `/api/items/{itemId}` and `/api/items/7` are one pattern; `url` contains `{id}` and no `%7B`.
  - `keeps operations apart`: two GraphQL operations at `/graphql` give two patterns; `/w/api.php?action=list` and `?action=stats` give two, with the action kept in `url`.
  - `knows what is already there`: table for `coversApi`: known `/pets/{pet_id}` covers `/pets/{id}`; known `/pets/1` does not; other method, host, length or operation does not.
  - `adds suggestions once`: adding the same list twice gives `added` 2 then 0 with `alreadyKnown` 2; 45 new ones keep the first 40 and `notKept` is 5; `published` entries are untouched.
  - `tells reading from changing`: `isWriteLike` is true for `/api/cart/add`, `/api/deleteItem/3`, `/api/item?action=delete` and false for `/api/addresses`, `/api/settings`, `/api/posts`; `isReadOnlyQuery` is true for `{ a }`, `query A { mutationLog }`, a fragment plus a query, and false for `mutation M { a }`, a query plus a mutation, `subscription S { a }`, an empty text.
  - `judges every kind of request`: one case per row 1 to 8, with the exact reasons `may change data`, `not clearly a read-only query`, `values are written into the query`; `api.shop.test` is recorded for `https://www.shop.test`, `badshop.test` is not, `partner.test` is when named.
  - `stores no private value`: calls holding `alice@x.test`, `jane-doe`, the word `pregnancy` in `q`, `lat=54.77`, `zip=90210`, `api_key=K-SECRET`, a token header and a 40-character path token; none of these appears in `JSON.stringify(toSuggestion(...))`, while `leftOut` names `api_key` and the header.
  - `keeps what is harmless`: `?page=2&sort=price` stays in `url`; order ID `88123` becomes `defaultValue`; the ID after `/users/` has none; `page_token` stays an optional parameter; `_=1700000000000` is gone.
  - `asks for what it did not store`: `q` in every call is required without a default; in some calls it is optional; a GraphQL variable `text` is a required `variable` parameter; a nested private value gives `unused`.
  - `refuses telling answers`: `{ access_token: 'abcdefgh1' }` and `{ 'a@x.test': {} }` give `unused`; `{ nextPageToken: 'abcdefgh1', items: [] }` does not.
- [ ] **Step 2: run** `npx.cmd vitest run tests/session-recording.test.ts`. Expected: FAIL, modules not found.
- [ ] **Step 3: implement**, then run it with `npx.cmd vitest run tests/site-tree.test.ts tests/no-comments.test.ts` and `npm.cmd run typecheck`. Expected: PASS.
- [ ] **Step 4: commit** `feat(discovery): group API calls into patterns`

## Task 2: Window, recorder and adding
**Files**
- Create: `src/server/discovery/visibleBrowser.ts`, `src/server/discovery/sessionRecorder.ts`, `tests/helpers/recordedSite.ts`
- Modify: `src/cli/index.ts` (`login`), `src/server/app.ts`, `src/server/routes/apiRouter.ts`, `src/server/discovery/{apiPromoter,discoverSite}.ts`, `src/server/healing/jsonHealer.ts`, `src/web/api/client.ts`
- Test: `tests/session-recording.test.ts`, `tests/v3-pillars.test.ts` (must keep passing)

**Interfaces**
- `visibleBrowser.ts`:
  - `windowProblem(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string | undefined`, using `detectHeadlessEnvironment`
  - `openVisibleBrowser(options?: { storageState?: PlaywrightStorageState; headless?: boolean }): Promise<VisibleBrowser>`; `VisibleBrowser { browser; context; page; close(): Promise<void> }` with narrow local types as `login` has now. Context options `viewport: null`, `serviceWorkers: 'block'`; launch options `handleSIGINT: false`, `handleSIGTERM: false`.
- `sessionRecorder.ts`:
```ts
export interface SessionRecorderOptions {
  store: BlueprintStore; sessionVault?: SessionVault; eventBus?: StudioEventBus; allowLocalhost?: boolean;
  openBrowser?: typeof openVisibleBrowser; maxMs?: number; loginWaitMs?: number;
}
export interface SessionRecorder {
  start(slug: string, hosts?: string[]): Promise<RecordingStatus>;
  status(slug: string): RecordingStatus | undefined;
  stop(slug: string): Promise<RecordingStatus>;
  answerLogin(slug: string, save: boolean): Promise<RecordingStatus>;
  close(): Promise<void>;
}
export function createSessionRecorder(options: SessionRecorderOptions): SessionRecorder;
```

  - Refusals throw `GrowthError` (404 unknown site, otherwise 409). `start` reserves the place before its first `await`, resolves once the window is open and does not wait for the page to load. A failed page load does not end the recording.
  - One `finish(endedBy)` promise serves every way of ending: read the login, wait up to 2 s for open answers, close the browser, group, save with `mutateSite` (source `manual`, reason `Recorded N APIs`; no save when N is 0), emit `site_updated`.
  - Listen on the context (`requestfinished`, `page`), so that pop-ups count. Read a body only after `judgeCall` says `api` and `request.sizes()` reports at most 2,000,000 bytes.
- `createApp` gains `openBrowser?: typeof openVisibleBrowser` for tests, `UnlatchApp.recorder`, and `close()` closes the recorder first.
- Routes, errors through the existing `growthHandler`:

| Route | Body | Response | Client |
|---|---|---|---|
| `POST /api/sites/:slug/recording` | `{ hosts?: string[] }`, 3 at most | `{ recording }` | `startRecording(slug, hosts?)` |
| `GET /api/sites/:slug/recording` | | `{ recording }`, `null` if none | `getRecording(slug)` |
| `POST /api/sites/:slug/recording/stop` | | `{ recording, site }` | `stopRecording(slug)` |
| `POST /api/sites/:slug/recording/login` | `{ save: boolean }` | `{ recording }` | `answerRecordingLogin(slug, save)` |
| `DELETE /api/sites/:slug/apis` | `{ apiUrl, method, operation? }` | `{ site }` | `removeSuggestion(slug, api)` |

  - Start is refused unless `isLoopbackHost` accepts the socket's address after removing `::ffff:`. Saving a login also calls `toolResponseCache.invalidateSite`, as the session route does. `DELETE` removes only entries with a `source`; otherwise 404.
- `from-api`: the body gains `operation?: string`, compared with `graphqlOperationName`, both when finding and when replacing the entry. The vault cookie is added with `resolveSessionContext`, `buildSameOriginSessionCookie(…, apiUrl, site.origin)` and `attachCookieHeader`.
- `promoteCapturedApiToTool`:
  - an entry with a `source` must be GET or GraphQL passing `isReadOnlyQuery`, else `ApiPromotionError('Only reading calls can become tools', 0, api)` without a request
  - with `variable` parameters the test body is `buildToolRequestBody` of the filled-in values; those parameters replace the guessed ones of the same name
  - `source: 'recorded'`: no `sampleItems`, and every `fingerprint.sampleValues` is `[]`
- `runTier25EndpointRediscovery` and the test loop in `discoverSite`: skip captured GraphQL whose query text fails `isReadOnlyQuery`. Skip any other captured POST for which `isWriteLike(url)` is true. A plain search POST keeps working.

`recordedSite.ts` is a local server with `/` (a script page), `/login` (form; the POST sets an `HttpOnly` cookie), `/api/items` and `/api/items/:id`, `/api/orders/:id` (401 without the cookie), `/graphql` (`Items`, `Search`, mutation `Buy`), `POST /api/orders`, `/api/stream` (never ends), `/api/hop` (redirects to `/api/items`). It logs method, path, `user-agent` and cookie of each request. Requests unlatch sends itself are recognisable by the `unlatch/` user agent.

- [ ] **Step 1: failing tests**: a real app with `openBrowser` calling `openVisibleBrowser({ ...options, headless: true })` and keeping the page, which the test then drives like a person
  - `records what the page calls`: visit two items and run `Items` and `Search`; after stop `capturedApis` holds `/api/items`, `/api/items/{id}` and both operations with `source: 'recorded'`; `/api/stream` does not delay stop beyond 3 s.
  - `repeats nothing`: log in, `Buy`, `POST /api/orders`; the server saw each exactly once and no request with an `unlatch/` agent; both changes are under `unused` and not in `capturedApis`.
  - `leaves no trace of private data`: type unique marker texts as password, search word and order content; no marker in any file of the data folder outside `sessions/`, in captured console output, in `GET /api/sites/:slug`, in the MCP `spec` resource or in the export.
  - `saves the login only when told`: `askAboutLogin` is true and the vault is empty; Save fills it without cookies of other hosts; a second run with Discard leaves it unchanged; with `loginWaitMs: 50` a late answer gets 409.
  - `opens signed in with a saved login`: the first page request carries the saved cookie.
  - `adds a private API as a tool`: with the login saved, adding `/api/orders/{id}` makes one request with the cookie and returns 201; the tool has no sample values; without a login it is 422 naming the session.
  - `adds one operation at a time`: adding `Search` with `params: { text: 'x' }` creates a tool that sends the `Search` text; `Items` is still not added; `text` missing gives 422 `Give an example value for: text`.
  - `refuses to add a change`: a stored entry with `source: 'recorded'` and method `DELETE`, or a mutation, gives 422 and no request.
  - `ends once however it ends`: closing the page, stop and a short `maxMs` together give one new revision; closing the page alone gives `endedBy: 'window'` and still offers the login; `browser.close()` gives `crash` and keeps the finds.
  - `refuses a second window`: two starts at once give one 200 and one 409 naming the site; another start works after stop.
  - `says why it cannot open`: `windowProblem({}, 'linux')` names the display when a browser is present; an `openBrowser` that throws gives 409 with its message, and a later start works.
  - `records a named host only`: calls to a second local server appear under `otherHosts`; after starting with that host they are suggestions.
  - `never repeats a mutation while repairing`: `runTier25EndpointRediscovery` with a `headlessAdapter` returning a captured mutation makes no request to it. The same for a captured `POST /api/cart/add`, here and in first discovery; a captured `POST /api/search` is still tested.
- [ ] **Step 2: run** `npx.cmd vitest run tests/session-recording.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: implement**, then `npm.cmd run build ; npm.cmd test` and `npm.cmd run typecheck`. Expected: only the known pillar3-ux failure remains.
- [ ] **Step 4: commit** `feat(discovery): record a browsing session`

## Task 3: Studio
**Files**
- Create: `src/web/components/RecordingPanel.tsx`
- Modify: `src/web/components/{SiteMap,SuggestedApis}.tsx`, `src/shared/capturedApis.ts`
- Test: `tests/ui-e2e.test.ts`

**Interfaces**
- `RecordingPanel: React.FC<{ site: SiteBlueprint; onSiteUpdated(site: SiteBlueprint): void; onToast(tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string): void }>`, drawn in `SiteMap` above Suggested APIs. It asks `getRecording` when opened and every 2 s while recording, and loads the site again once it turns `finished`, so that a closed window shows up by itself. A refusal appears in the panel with its text.
- `SuggestedApis`: operation name after the address, the `leftOut` line, the `[x]` button, inputs also for `variable` parameters, `operation` sent with Add. Under the inputs of a recorded row: "This example is saved with the tool, and agents can see it."
- `findApiTool`: for GraphQL compare the tool's `requestBodyTemplate.query` with the query text in `api.requestBody`, so unnamed operations at one address are told apart.

- [ ] **Step 1: failing browser tests** with the headless `openBrowser` and `recordedSite`
  - `records and adds an API`: press Record, the test drives the recorded page, press Stop; "Recorded GET /api/items/{id}" appears, Add it, Open runs it in the Playground.
  - `notices a closed window`: close the recorded page; within 5 s the panel shows the result without a click.
  - `asks about the login`: Save login shows the site as having a session; the question is gone after a reload.
  - `shows why it cannot record`: an `openBrowser` that throws shows its message and Record is usable again.
  - `removes a suggestion`: `[x]` removes the row, also after a reload.
  - `fits 390x844` while recording and with a finished result, using the existing overflow helper.
- [ ] **Step 2: run** `npm.cmd run build ; npx.cmd vitest run tests/ui-e2e.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: implement** with components from `ui.tsx`, then rerun it with `npm.cmd run typecheck` and `npx.cmd vitest run tests/no-comments.test.ts`. Expected: all pass.
- [ ] **Step 4: check by hand** once, because no test opens a visible window: record the Drift Lab page `/lab/spa` in the running app, close the window with its X, and see the result appear.
- [ ] **Step 5: commit** `feat(studio): record a session from the Map`
