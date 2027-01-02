# API Paths in Scripts: Spec and Plan
A website's own JavaScript usually names API addresses that the pages unlatch opened never called. With this feature the user presses **Search scripts** on the Map tab. unlatch reads the site's scripts as text, without running them, and lists the API addresses it finds, best first. Nothing found is called during the search. The first call happens when the user presses **Add as tool**, and only as a read (GET). Anything else is counted as "not used" and never called.

It builds on plan 1 (`source`, `params`, the suggested list, tools with parameters) and plan 2 (`apiPatterns.ts`, the login cookie when adding, only reading calls become tools).

## What existing programs do
| Program | What it does | We take | We leave out, and why |
|---|---|---|---|
| [LinkFinder](https://github.com/GerbenJavado/LinkFinder/blob/master/linkfinder.py) | One large text pattern over the file: any quoted string that looks like an address, path or file name | Looking at bare strings too, as weak evidence | The pattern itself: no method, no joined strings, much noise, and it can hang (below) |
| [jsluice](https://github.com/BishopFox/jsluice) ([calls](https://github.com/BishopFox/jsluice/blob/main/url-matchers.go), [XHR](https://github.com/BishopFox/jsluice/blob/main/url-match-xhr.go), [joined strings](https://github.com/BishopFox/jsluice/blob/main/tree.go)) | Parses to a syntax tree and looks at places that take an address: `fetch`, `XMLHttpRequest.open`, jQuery, `location`. Reads the method from the options object or first argument. Replaces unknown parts of a joined string with `EXPR`. Leaves the method empty for other calls | Reading call shapes, the method rules, placeholders for unknown parts, "method unknown" as an answer | The parser (a Go library), page navigation (`location`, `window.open`), its secret finder, and the source snippet with each result, which can hold keys |

## Pattern, parser or scanner
| Approach | Noise and missed calls | Dependencies and safety |
|---|---|---|
| Text pattern | Most noise. Misses templates, never knows the method | None, but slow input is easy to craft: a LinkFinder-style pattern took 3.4 s on 40,000 characters, 14 s on 80,000 and 56 s on 160,000 |
| Full parser (such as acorn) | Least noise | A new dependency, a large tree in memory, one syntax error loses the file, deep nesting can overflow the stack |
| **Our own scanner (chosen)** | Splits the file into strings, names and marks in one pass, then reads call shapes. Does not know variable scopes, so some addresses are missed | None. No recursion, bounded work |

A throwaway prototype was run on published bundles from npm:

| Bundle | Size | Time | LinkFinder-style pattern | Prototype |
|---|---|---|---|---|
| unlatch Studio | 0.4 MB | 0.07 s | 31, no templates | 31, all real; 3 of its calls missed |
| n8n editor app | 4.8 MB | 0.3 s | 970 | 363 read or write addresses, mostly without the site's `/rest` prefix |
| mermaid, swagger-ui, n8n vendor (no API of their own) | 9.4 MB | 0.9 s | 544 | 0 |
| Verdaccio web app | 1 MB | 0.15 s | 138 | **0: a miss.** Its calls go through its own helper, without a method or an `api` part |

Against the TypeScript parser the scanner read 233,443 of 233,444 strings correctly. The first prototype also hung, on `=/[` repeated, so the limits below are necessary, not decoration.

## Behaviour
**When it runs.** Only when a user presses Search scripts. Not at mapping: it costs up to 45 requests and its results are guesses. Agents have no way to start it.

**What is requested**
1. Pages: Home and the example page of the first 4 live branches, loaded as when growing (same login, headers, browser setting and 500 ms pause). A page opened in the browser makes its usual calls, as at discovery; unlatch adds none.
2. Script files, one at a time, no retry, **without login or saved headers**: `<script src>`, `<link rel="modulepreload">` and `<link rel="preload" as="script">`, then files named in scripts already read (`"./chunk-a1.js"`; only strings starting `./`, `../`, `/` or `http` and ending `.js` or `.mjs`). With the browser, scripts added while the page runs are in the rendered page too.
3. Inline scripts are read from the page. `type="application/json"` and other data types are skipped.

**Files on another host.** Read automatically: the site's own host and its subdomains (`static.shop.example` for `shop.example` or `www.shop.example`). Any other host is only named with its file count and a **Read them too** button. This is the narrow exception to "own host": it is one the user approves, for one search, only for hosts the site's pages load scripts from, and nothing private is sent. A file is ignored if it lands on a host not allowed here, or answers with a web page.

**What counts as an API address**

| Evidence | Example | Method |
|---|---|---|
| `fetch(address)` | `fetch("/api/items")` | GET; with options, their `method`; GET if they are written out without one; unknown if they are a variable |
| `.get .getJSON .post .put .patch .delete .head`, any case, on something | `http.get("/api/items")` | the verb |
| A method just before the address | `x.open("GET", "/api/a")` | that method |
| `url:` in an options object | `axios({ method: "post", url: "/api/b" })` | `method` or `type` in the same object, else unknown |
| Another call with options naming a method | `send("/api/c", { method: "PUT" })` | that method |
| Another call, or a bare string | `load("/api/d")` | unknown |

The first five are "requests" (`url:` only with a method). The path is "marked" if a part is `api`, `apis`, `rest`, `ajax`, `rpc`, `wp-json` or `v1`-style, or it ends in `.json`. Kept: marked addresses, and unmarked ones only from requests.

**Joined strings.** `+`, templates and `.concat(…)` are the same thing. An unknown part becomes a placeholder. Plan 2 names them `{id}`, `{id2}` from the left; names in minified code would say little anyway.
- `` `/api/items/${id}` `` gives `/api/items/{id}`. A literal part `{petId}` or `:petId` is a placeholder too.
- `"/api/items?page=" + p` gives a parameter `page`: required if every place that calls the address sends it, otherwise optional (plan 2's rule).
- `"/api/list" + (q ? "?q=" + q : "")` gives `/api/list`: an unknown end glued to a word is dropped.
- `BASE + "/items"` uses `BASE` when that name (3 letters or more) is given exactly one string in the file. Otherwise an unknown beginning is accepted only before a marked path and is taken as the site itself.
- Numbers and IDs inside an address become `{id}` before grouping, so that plan 2 does not keep the value as an example. It may be the user's own.
- Unmarked request paths get a base when one is known: the only `baseURL`/`baseUrl` string on the site's host, otherwise the prefix that turns at least 2 of them into APIs already known (`/settings` and `/users`, known as `/rest/settings` and `/rest/users`, give `/rest`).

**Thrown away**

| Example | Why |
|---|---|
| `/users` in `navigate("/users")` | a page, not a request |
| `/static/logo.svg`, `/app.js`, `/help.html` | files |
| `/api/v2` as a bare string | only a base address |
| `` `/api/v${n}/items` ``, `` `/${a}/${b}` `` | unknown inside a part; first part unknown |
| `"text/html"`, `/^\/api\//`, `// "/api/old"` | not a path; a regular expression; a comment |
| `https://maps.other.example/api/x` | another host. Subdomains of the site's host are kept and shown with their host |
| `/api/graphql` | needs a POST; counted as not used, recording (feature 2) covers it |
| `/api/logout`, `/api/cart/add` | `isWriteLike` (plan 2); counted as not used |

**Ranking**, highest first: request +4, marked or base known +3, GET stated +1, unknown beginning −1, has a placeholder −1, `isNonPrimaryApiCandidate` (config, telemetry, status) −3. Ties: shorter path, then order found. The best 40 are stored, in that order, and the list shows 10 first.

**Repeats.** `groupApiCalls` joins calls to one address, and a call whose method is unknown is grouped as a GET. The row says "method not stated" if no call in the group states GET. Groups with another method are "not used". A found API is already known, and left out, if an entry in `capturedApis` has the same method and `apiShape` **and** `coversApi` it. So a published `/pets/{pet_id}` hides a script's `/pets/{id}`; a discovered `/pets/1` does not, since the pattern is more useful.

**Approving and rejecting**
- **Add as tool** is plan 1's: each `{id}` shows an empty, required input, since nobody knows a value yet. The typed value is used for the one call and becomes the default.
- Failures appear in the row, keep the typed values and leave the suggestion in place:

| Answer | Message |
|---|---|
| 401, 403 or a login page | "Requires browser session or auth headers". Save a login for the site, then press Add again |
| 404, 405 | "HTTP 405 …", plus, if the method was not stated, "The script does not say how this address is called, so it was tried as a read (GET)" |
| Not JSON, or an empty list | the existing messages |
| One object | becomes a single-item tool, also without a placeholder (`/api/profile`) |

- **Dismiss** replaces plan 2's `[x]` on published and script rows. The entry stays stored as dismissed, so a later search or reading finds it known and does not bring it back. "Dismissed (3)" lists them with **Restore**. Recorded rows keep `[x]`, which removes them for good, since their address may hold something private.
- A new search replaces script suggestions that are neither in use nor dismissed. If Home cannot be read, or it names script files and none can be read, nothing changes and the user gets an error.

## What the user sees
```
robots.txt · sitemap 5,994 pages · 14 scripts      [Record] [Check published files] [Search scripts]
6 files on cdn.example.net were not read           [Read them too]

Suggested APIs (3)        9 more are not used: they change data or need something we cannot send
  GET /api/products/{id}   Found in scripts   id [    ]        [Add as tool] [Dismiss]
  GET /api/reviews         Found in scripts                    [Add as tool] [Dismiss]
      Method not stated in the script. It will be tried as a read (GET).
  GET /api/stock           ✓ fetch_stock_api                   [Open]
Dismissed (3)
```
After a search, a toast says "3 APIs found in 14 scripts" or "No new API addresses in 14 scripts".

## Data changes
In `types.ts` and `schemas.ts`, all optional:
```ts
export interface ScriptSearch {
  searchedAt: string;
  files: number;
  skippedFiles: number;
  unusedApis: number;
  otherHosts: { host: string; files: number }[];
}
```
- `SiteBlueprint.scripts?: ScriptSearch`, left out of the MCP `spec` resource and exports, like `published`.
- `CapturedApiEndpoint.methodGuessed?: true`, stored with `method: 'GET'` and removed once a call worked.
- `CapturedApiEndpoint.dismissed?: true`, only on `published` and `script` entries.
- A script suggestion is what `describePattern` returns plus `source: 'script'`, `statusCode: 0`, `contentType: 'application/json'`, and `itemsJsonPath: '$'` when the path ends in a placeholder (plan 1's rule without a schema). Its `path` parameters have no default. It has no `description`.
- As for recorded entries, `sampleItems` and `fingerprint.sampleValues` stay empty after adding: the answer may be the user's own data.

## Limits
| What | Limit |
|---|---|
| Pages / script files / whole search | 5 / 40 requested / 60 s |
| Each page / each file | 15 s / 10 s |
| Size | 5 MB a file (larger is skipped), 20 MB together |
| Work per file | 3,000,000 tokens; look-ahead of 200 tokens per call, 5,000,000 in all; then the search of that file stops and keeps what it has |
| Regular expression literals | 20,000 characters; after 100 that do not close, `/` is read as division |
| Address / query name / query names | 300 characters / 40 characters / 20 |
| Stored | 40 suggestions, 200 dismissed (oldest dropped), 10 other hosts |

## Safety
- Scripts are text to us: never run, stored, logged or quoted in errors.
- **Keys and tokens.** Query values are kept only as plan 2 allows (`sort=price`, `format=json`, small numbers, never under a secret name). An address is thrown away whole if it has a user name or `@`, if a part split at `-`, `_`, `.` or `~` has 16 or more characters mixing letters and digits, or 24 or more of any kind, or if a part containing a digit follows one that sounds secret (`isSensitiveHeaderName`: `/token/a1b2`). This check runs before grouping, which would turn the part into a placeholder. A short all-letter secret in a path cannot be told from a word; that is the known gap.
- **Personal data.** On a site with a saved login or login header, bare strings in inline scripts are ignored, since page data there may name the user.
- Every address goes through the private-address and redirect checks. Addresses on subdomains that are loopback or private are dropped with `assertSafeUrl`.
- Only GET is ever sent, once per press of Add. Agents cannot search, add, dismiss or see suggestions.

## Left out
Page chunks whose names are computed, source maps, GraphQL queries in scripts, headers and bodies (only non-GET calls need most of them), query names from `params: { … }` objects, variable tracking across scopes, helpers such as Verdaccio's, and automatic repeat searches.

## Calls made
- Robots rules do not block script files or the search, because a user starts it. Plan 1's note still marks disallowed suggestions.
- A published or recorded entry replaces an unused, undismissed script suggestion for the same API, because it knows more. A dismissed one does not hide a recorded API: the user has just used it.
- Hosts approved with **Read them too** are not remembered.

## Fit with plan 2
Used as they are: `groupApiCalls` (without `shape`, so siblings such as `/api/users` and `/api/orders` never merge), `describePattern`, `apiShape`, `coversApi`, `isWriteLike`, `isRecordedHost`.

**`addSuggestions` does not fit and is not used for scripts.** It treats everything `coversApi` accepts as known, so a known or dismissed `/api/items/{id}` would also hide `/api/items/recent`. For observed calls that is right, since `recent` may be a value. A script writes `recent` out, so it is a different API. `addScriptApis` therefore asks for the same `apiShape` as well.

## Open for the user
1. API addresses on unrelated hosts are left out; only the site's host and its subdomains are suggested. Default: yes.
2. Script files on other hosts are read only after a click. Default: yes.

---

# Implementation plan
**Constraints:** no comments in `src/**`, `tests/**`, `scripts/**`; no new dependency; PowerShell 5.1 (`npx.cmd`, `;`); tests use local servers and made-up data only; run `npm.cmd run build` before `mcp-protocol`, `packaging-and-cli`, `pillar3-ux`, `qol-and-codemode` or `ui-e2e`. `tests/pillar3-ux.test.ts` "exports standalone portable MCP package…" already fails in this worktree. Find places by name, not line. Names marked (plan 1) or (plan 2) exist once those are built; check them first.

## Review focus
1. A crafted 1 MB file (`=/[`, `f(`, `` `/a${ `` repeated): finishes within the limits. (Task 1)
2. A key in an address, as a query value or as a path part: absent from the saved site, answers and events. (Tasks 1, 2)
3. A regular expression containing a quote, `if (a) /"/.test(b); fetch("/api/ok")`: the rest of the file is still read correctly. (Task 1)
4. A site that answers every address with its home page: script files are ignored, no suggestions. (Task 2)
5. A dismissed `/api/items/{id}`: stays dismissed after a new search, without hiding `/api/items/recent`. (Task 2)

## Task 1: Read calls from script text
**Files**
- Create: `src/server/discovery/scriptScanner.ts`, `src/server/discovery/scriptApis.ts`, `tests/script-apis.test.ts`
- Modify: `src/shared/{types,schemas}.ts`

**Interfaces**
- `scriptScanner.ts`: `interface Token { kind: 'name' | 'string' | 'number' | 'regex' | 'mark'; text: string }`, `scanScript(source: string): Token[]`.
- `scriptApis.ts`:
  - `interface ScriptCall { address: string; method?: string; request: boolean; bare: boolean }`. Unknown parts are written `{x}`; `bare` means a string outside any call.
  - `interface ScriptFindings { calls: ScriptCall[]; imports: string[]; bases: string[] }`
  - `readScript(source: string): ScriptFindings`; never throws
  - `suggestApis(findings: ScriptFindings[], site: Pick<SiteBlueprint, 'url' | 'capturedApis'>): { apis: CapturedApiEndpoint[]; unused: number }`: rank order, known ones left out, not yet cut to 40. An unknown query value is passed to `groupApiCalls` as empty (`page=`).
  - `isSameApi(known: CapturedApiEndpoint, api: CapturedApiEndpoint): boolean`: same method and `apiShape`, and `coversApi(known, api)`

**Scanner rules the tests leave open**
- One loop, no recursion, no regular expression over more than one token. Comments and spaces give nothing. A quote ends at its partner or at a line break. Decode `\x`, `\u`, `\u{}` and simple escapes. A string over 1,000 characters is emitted empty.
- A template is rewritten as a joined string: `` `a${x}b` `` gives `"a" + ( x ) + "b"`. After a name, `)` or `]` it is also wrapped in `(` `)`, so a tagged template reads as a call. Keep a stack of `{` and template openings to know which `}` resumes a template.
- `/` starts a regular expression at the start, after a mark other than `)` or `]`, or after a keyword such as `return`, `typeof`, `case`, `in`, `of`. After `)` only if its `(` followed `if`, `while`, `for` or `with`, so keep a stack of openings.
- Reading an address: take operands joined by `+` until `,`, `;` or a closing mark. An operand that is not a string is an unknown part. Give up if the expression goes on with `?`, `=`, `<`, `>`, `&` or `|`; strings inside it are then looked at on their own. A string already used in a call is not looked at again.

- [ ] **Step 1: failing tests**
  - `reads strings, templates and comments`: `'a'+"\x2fb"` gives strings `a` and `/b`; nested `` `x${`y${z}`}w` `` gives `x`, `y`, `w` among its strings; a commented address gives none.
  - `tells a regular expression from a division`: Review focus 3 finds `/api/ok`; `a = b / c; fetch("/api/x") / 2` finds `/api/x`; `s.replace(/\/api\/x/g, "")` finds nothing.
  - `works out the method`: one assertion per row of the evidence table, plus `fetch("/api/x", options)` with `method` undefined.
  - `turns joined strings into patterns`: every example under "Joined strings", in all three forms; `t.get("/api/users/".concat(n, "/posts"))` gives `/api/users/{id}/posts`; `const API_ROOT = "/api/v2"; fetch(API_ROOT + "/things")` gives `/api/v2/things`; `` `/api/a/${x}/b/${y}` `` gives `/api/a/{id}/b/{id2}` with two required `path` parameters without a default, and so does `/api/a/7/b/8`.
  - `finds the base address`: `baseURL: "/rest"` with `c.get("/users")` gives `/rest/users`; so do two known `/rest/…` APIs; with two different bases and no known APIs it stays `/users`.
  - `throws away what is not an API`: every row of that table gives no suggestion; `/api/graphql`, `/api/logout` and a POST-only address each raise `unused` by 1.
  - `never keeps a key`: `/api/x?key=AbCd1234EfGh5678`, `/hooks/T01/abcdef0123456789abcdef`, `/api/token/a1b2`, `https://u:p@own.test/api/x`; the JSON of the result contains none of the secrets, and the first gives `/api/x` with a `key` parameter without a default. `?format=json` keeps its value.
  - `ranks good suggestions first`: among 60 bare `/api/noise-…` strings and one `fetch("/api/orders")`, the first of 40 is `/api/orders`; `/api/telemetry` ranks after `/api/orders`.
  - `leaves out known APIs`: with a known `/api/items/{item_id}`, `/api/items/{id}` is absent, `/api/items/{id}/reviews` and `/api/items/recent` are present; with a discovered `/api/items/7`, `/api/items/{id}` is present.
  - `keeps siblings apart`: six addresses `/api/a…f` give six suggestions.
  - `finishes on crafted files`: 1 MB each of `=/[`, `f(`, `f("/a",`, `"/a".concat(`, `` `/a${ ``, `{url:"/a",`, `"\n`, and one unclosed quote followed by backslashes; each under 5 s and no throw (the prototype needed at most 1.2 s).
- [ ] **Step 2: run** `npx.cmd vitest run tests/script-apis.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: implement**. Reuse `isNonPrimaryApiCandidate`, `isSensitiveHeaderName`, `isIdSegment` (plan 2 exports it), `isRecordedHost` and `apiPatterns.ts`. Never pass a pattern through `new URL().href`, which encodes the braces.
- [ ] **Step 4: run** the same test with `npx.cmd vitest run tests/no-comments.test.ts` and `npm.cmd run typecheck`. Expected: all pass.
- [ ] **Step 5: commit** `feat(discovery): find API addresses in script text`

## Task 2: Search a site, add and dismiss
**Files**
- Create: `src/server/discovery/scriptFiles.ts`
- Modify: `src/server/growth/siteGrower.ts`; `src/server/discovery/{apiPromoter,publishedSources}.ts`; `src/server/routes/apiRouter.ts`; `src/server/discovery/apiPatterns.ts`; `src/server/mcp/mcpServerFactory.ts`; `src/server/export/portableExporter.ts`; `src/web/api/client.ts`
- Test: `tests/script-apis.test.ts`, `tests/mcp-protocol.test.ts`

**Interfaces**
- `scriptFiles.ts`:
  - `readSiteScripts(pages: { url: string; html: string }[], options: { siteUrl: string; hosts: string[]; signedIn: boolean; deadline: number } & Pick<FetchOptions, 'allowLocalhost' | 'fetchImpl' | 'lookupImpl'>): Promise<{ findings: ScriptFindings[]; files: number; skippedFiles: number; otherHosts: { host: string; files: number }[] }>`. Files use `fetchPage(url, { maxRetries: 0, maxResponseBytes, timeoutMs })` with no headers. A file is allowed if `isRecordedHost(url, siteUrl, hosts)`; check the final `url` the same way, and ignore a body whose type is HTML or that starts with `<`. `hosts` counts only for hosts found in these pages. `signedIn` drops `bare` calls of inline scripts.
- `scriptApis.ts`: `addScriptApis(site: SiteBlueprint, found: { apis: CapturedApiEndpoint[]; unused: number }, search: Omit<ScriptSearch, 'unusedApis'>): SiteBlueprint`, pure. Drops script entries that are neither in use (`findApiTool`) nor dismissed, then adds those of `apis` that no remaining entry `isSameApi` to, up to 40 undismissed script entries, in rank order after all others.
- `apiPatterns.ts`: `dropScriptRepeats(site: SiteBlueprint, found: CapturedApiEndpoint[]): SiteBlueprint` removes unused, undismissed script entries with the method and `apiShape` of a found one. `addSuggestions` (for recorded entries) and `addPublished` call it first. `addSuggestions` no longer counts a dismissed entry as known. `addPublished` keeps dismissed entries and does not add a published API again that `isSameApi` as a dismissed one. `isSameApi` lives here too if imports would otherwise form a circle.
- `SiteGrower.searchScripts(slug: string, hosts?: string[]): Promise<SiteBlueprint>`: in the site's queue; load pages with the login handling that `discover` has (share it, do not copy it); save with `change`, matching known APIs against the **latest** site. Errors: `GrowthError(409, 'The home page could not be read')`, `GrowthError(409, 'None of the scripts could be read')`.
- `POST /api/sites/:slug/scripts` with `{ hosts?: string[] }` (at most 10) through `growthHandler`, answering `{ site }`; client `searchScripts(slug: string, hosts?: string[]): Promise<SiteBlueprint>`.
- `PATCH /api/sites/:slug/apis`, beside plan 2's `DELETE`, with `{ apiUrl: string; method: string; dismissed: boolean }`, answering `{ site }`, 404 if there is no such `published` or `script` entry. These two sources never hold GraphQL, so `operation` is not needed. Client `setApiDismissed(slug: string, api: CapturedApiEndpoint, dismissed: boolean): Promise<SiteBlueprint>`.
- `probeCapturedApiDirectHttp`: a GET that ends on a login address (`isRedirectedToAuthUrl`) gives the same reason as 401. For an entry with a `source`, an answer that is an object with at least one plain value and no array at its top level counts as `single` (plan 1) even without `itemsJsonPath: '$'`.
- `promoteCapturedApiToTool`: plan 2's rule for `source: 'recorded'` (no `sampleItems`, empty `sampleValues`) also holds for `'script'`; remove `methodGuessed` on success. `POST …/tools/from-api` adds the "tried as a read" sentence to a failure of a `methodGuessed` entry. The login cookie and the refusal of changing calls come from plan 2.

- [ ] **Step 1: failing tests** through a real app and a local site that records method, path and cookies
  - `finds and adds an API no page has called`: Home loads `/app.js`, which imports `./chunk.js`, which fetches `` `/api/items/${id}` ``. After the search the suggestion is stored and `/api/items/…` got **0 requests**; adding with `id: 3` makes exactly one GET, and the tool runs with 4.
  - `sends only what it says`: script requests carry no `cookie` though the site has a saved `Cookie` header and a login; the server saw only GET; Home, live branch pages and script files are the only paths requested.
  - `asks before reading another host`: a second server on another port is not contacted; `otherHosts` names it with its file count; with `hosts` it is read; a host in `hosts` that no page uses is not contacted; a same-host script that redirects there is ignored.
  - `keeps to its limits`: 60 linked files give 40 requests; a 6 MB file is skipped and counted; with a passed deadline the result is still saved.
  - `takes a home page answer for nothing`: every `.js` address returns the home HTML; error 409, earlier suggestions kept.
  - `keeps rejected suggestions away`: dismiss `/api/items/{id}`, search again: one entry, still dismissed, while a new `/api/items/recent` appears; restore clears the flag; the same `PATCH` on a recorded entry gives 404; a dismissed published API stays dismissed after a new reading.
  - `replaces old suggestions, keeps used ones`: a new build without two addresses drops the unused one and keeps the one in use.
  - `lets better evidence win`: adding the same API as `published`, or as `recorded`, removes the script entry; one in use stays.
  - `explains failures`: 401 and a redirect to `/login` give the login reason; 405 on a guessed method includes "tried as a read"; no tool is added and the suggestion stays.
  - `adds a private API with the saved login`: 201 for an API that needs the cookie; neither `sampleItems` nor `sampleValues` is stored.
  - `keeps page data out on signed-in sites`: `window.d = "/api/users/jane"` inline is found without a login and absent with one.
  - `adds a single object`: `/api/profile` answering `{"name":"x"}` gives a `detail` tool; `{"items":[]}` gives 422.
  - in `mcp-protocol`: `spec` contains neither `scripts` nor script suggestions, and no agent tool starts a search.
- [ ] **Step 2: run** `npx.cmd vitest run tests/script-apis.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: implement**, then `npm.cmd run build ; npm.cmd test` and `npm.cmd run typecheck`. Expected: only the known pillar3-ux failure remains.
- [ ] **Step 4: commit** `feat(discovery): suggest APIs found in a site's scripts`

## Task 3: Studio
**Files**
- Modify: `src/web/components/SiteMap.tsx` (growing tree Task 8), `src/web/components/SuggestedApis.tsx` (plan 1)
- Test: `tests/ui-e2e.test.ts`

**Interfaces**
- `SiteMap`: **Search scripts** button with a busy state, "N scripts" in the summary line, one line per other host with **Read them too** (which searches again with that host), and the toast. The "not used" number under Suggested APIs is `published.unusedApis` plus `scripts.unusedApis`; plan 2 shows its own in the recording panel.
- `SuggestedApis`: on `published` and `script` rows that are not in use, **Dismiss** in place of `[x]`; recorded rows keep `[x]`. Also the "Dismissed (N)" group with **Restore**, and the "Method not stated" note for `methodGuessed`. Its count leaves out dismissed entries.

- [ ] **Step 1: failing browser tests** on the fixture site with script overrides
  - `searches scripts and adds an API`: press Search scripts, see `/api/products/{id}` with "Found in scripts" and an empty input, type 1, Add, Open runs it in the Playground.
  - `dismisses and restores`: a script row has Dismiss and no `[x]`, a recorded row the reverse; Dismiss hides the row; it is still hidden after a second search and a reload; Restore brings it back.
  - `offers files on another host`: the line names the host, and the button makes its API appear.
  - `fits 390x844` with a 120-character path, using the existing overflow helper.
- [ ] **Step 2: run** `npm.cmd run build ; npx.cmd vitest run tests/ui-e2e.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: implement** with components from `ui.tsx`, then rerun it with `npm.cmd run typecheck` and `npx.cmd vitest run tests/no-comments.test.ts`. Expected: all pass.
- [ ] **Step 4: commit** `feat(studio): search scripts for APIs`

Documentation belongs to the documentation task that follows all three features.
