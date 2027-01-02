# Rotating Proxies: Spec and Plan
A proxy is a computer that fetches web pages for you, so that the website sees its address instead of yours. With this feature you paste a list of proxies you already have into Settings and switch them on. unlatch then spreads its visits over them, skips a proxy that is broken and comes back to it later, and keeps a site you are logged in to on one proxy. Each tool run in Studio shows which proxy served it. unlatch does not find, sell or include proxies. While the list is off, everything works exactly as today.

**What it is not.** Rotation is not a way around a site's refusal. A 403, a 429 or a CAPTCHA page is an answer from the site: it is reported as today and never causes a switch of proxy. The pause between pages and all limits count per site, however many proxies there are.

Built after plans 1 to 3. It uses `visibleBrowser.ts` and `sessionRecorder.ts` from plan 2.

## What existing programs do
| Program | What it does | We take | We leave out, and why |
|---|---|---|---|
| Scrapy [HttpProxyMiddleware](https://github.com/scrapy/scrapy/blob/master/scrapy/downloadermiddlewares/httpproxy.py) | One proxy per request; takes the login out of the address and sends it as a header; removes that header when the proxy changes; obeys `no_proxy` | Login kept apart from the address; a "connect directly" host list | Proxies from environment variables: invisible in Studio |
| [scrapy-rotating-proxies](https://github.com/TeamHG-Memex/scrapy-rotating-proxies) ([source](https://github.com/TeamHG-Memex/scrapy-rotating-proxies/blob/master/rotating_proxies/expire.py)) | Uses every proxy once per cycle; a dead one is tried again after a growing wait | Growing wait, comes back by itself | Treating any status but 200 as "banned" and moving on: the opposite of our rule |
| Crawlee [proxy management](https://crawlee.dev/js/docs/guides/proxy-management) | Takes turns; a session is tied to one proxy; a browser page uses its session's proxy; shows `proxyInfo` | All four | Changing proxy, session and browser fingerprint after a block |
| undici [ProxyAgent](https://github.com/nodejs/undici/blob/v7.x/docs/docs/api/ProxyAgent.md) | Opens a tunnel (`CONNECT`) through the proxy | The tunnel, built from undici's own parts (below) | The class itself: a failed proxy login is only visible in an error text, a silent proxy has no time limit of its own, and a user name without a password is not sent |
| Playwright [proxy option](https://playwright.dev/docs/network#http-proxy) | Proxy per browser context | That | SOCKS: Chromium cannot log in to it, undici's support is new |

## Sending through a proxy
**Dependency:** `undici` `^7.30.5` (MIT). `package-lock.json` already holds 7.30.5 because `cheerio` 1.2 needs it, so nothing new is downloaded. It needs Node 20.18.1 or newer, as does that cheerio; `engines` is corrected from 20.0.0 to 20.18.1. undici 8 needs Node 22.19, so not that one. The desktop app (Electron 35, Node 22) lists its packages separately and needs the same line.

**No mixing:** direct requests keep Node's own `fetch`. Proxied ones use undici's `fetch` with undici's `Agent`, both from the package. A package dispatcher is never given to Node's `fetch`: it worked on Node 26 here, but Node 20 to 26 contain undici 6, 7 or 8. The answers differ only in class; the code uses `status`, `headers`, `url`, `text()` and `body.getReader()`, never `instanceof Response`.

**Always a tunnel**, also for `http://` pages. Until the tunnel stands, nothing has reached the site, so every failure before that belongs to the proxy, and trying the next one can never repeat a request, not even a POST. Cost: a proxy that allows tunnels only to port 443 cannot open `http://` pages, and says so as "cannot reach this site".

| Before the tunnel stands | Name | Pauses the proxy | Next proxy |
|---|---|---|---|
| Connection refused, reset, unknown host, bad certificate of the proxy | `refused` | yes | yes |
| No tunnel after 5 s | `timeout` | yes | yes |
| 407 | `login` | yes | yes |
| Any other answer than 200, such as 502 or 403 | `unreachable`: this proxy cannot reach this site | no | yes, except with a login |

After that, everything counts as the site's: status codes, a slow answer, a broken connection. fetchPage repeats those as today, **on the same proxy**.

Checked with undici 7.30.5 and playwright-core 1.66 against local proxies: the four cases arrive as our own error class inside `err.cause`; HTTPS sites, `https://` proxies and parallel requests work; idle tunnels do not keep a process alive. Playwright shows a proxy's 407 or 502 as if the site had sent it and sends localhost through the proxy unless told otherwise, hence the check before opening a page and the `bypass` below.

## Behaviour
**One piece of work, one proxy.** A *run* is one tool run (with its repeats, further pages and repairs), one page discovery, or one reading of published files. A run keeps its proxy until that proxy fails. The next run takes the proxy that has rested longest. So growing 30 branches uses all proxies in turn, while a retry after a 429 does not switch.

**A login belongs to one exit.** A request carries a login if it has a saved session (`storageState`) or a header for which `isSensitiveHeaderName` is true. Its proxy is the one with the highest `sha256(host + "\n" + proxy id)`, host without `www.`. This needs no shared memory: Studio, agents' stdio servers and the CLI all choose the same one, also after a restart. While it is paused, the next highest takes over; afterwards the first returns, because the login was made there. The login window and the recording window use the same rule.

**Health**, kept in memory per process: a failure pauses a proxy for 30 s, then 60 s, doubling up to 10 min; a tunnel clears it. Failures of attempts that began before the pause do not count again, so ten parallel requests are one failure. A new password gives a fresh start.

**When none works:** a request tries at most 3 proxies. If all are paused or fail, it ends with "No proxy works right now (3 paused). Next try in 24 s." or "3 proxies could not reach this site." It **never** goes out directly. For tools this is a `transient_http` error, as when the network is down: no repair, no change to the tool.

**Several processes:** all read `settings.json` before each decision, so a change in Studio takes effect at the next request everywhere. Pauses are not shared; each process finds a dead proxy itself, at a cost of 5 s at most.

**Who goes through the pool**

| Sender | Pool | Why |
|---|---|---|
| Discovery, growing, `explore_page`, robots, sitemaps, specs, script files, testing an API, tool runs, paging, health checks, repair, picker | yes | All visit the site; all use `fetchPage` or `fetchBytes` |
| Headless browser: pages, action tools, endpoint rediscovery | yes, one proxy per page | All use `withPooledPlaywrightPage` |
| Login window (`unlatch login`), recording window | yes, as a login | The session must be made at the exit that later uses it |
| Webhooks | no | They go to the user's own service, carry its signature and must work when all proxies are down |
| LLM calls | no | They carry an API key, and Ollama is on localhost |
| Studio, REST and MCP themselves | no | Incoming, not outgoing |

**One place decides:** `throughPool` in `src/server/proxy/proxyPool.ts`. Direct, in this order: list off; host in "Connect directly" (it and its subdomains); address on localhost. Otherwise a proxy.

## Private addresses
**Still checked, before every request and redirect, as today:** protocol, private, link-local and metadata addresses, and what the name resolves to on this computer.

**No longer certain:** the proxy looks the name up again and may get another address. Today the same gap exists for a moment between our check and Node's connection; with a proxy, the second lookup happens elsewhere. A remote proxy could thus be led to an address in *its* network. For a proxy on your own machine or network, the risk is today's. Sending the checked address instead of the name would close the gap, but many proxies refuse bare addresses. The proxy's owner sees the host names you visit, and everything on `http://` pages.

**Address of a proxy:** localhost and private networks are allowed, since many people run one there. Only someone with access to Studio's settings can type it; no site or agent can. Metadata and link-local addresses are refused.

**Localhost targets never use a proxy,** including names that resolve to localhost. In a page opened through a proxy, requests to localhost are blocked, not sent directly. If a page opened directly leads to a host that needs a proxy, it stops with "This page leads to shop.example, which must go through a proxy."

**The one exception, for demonstration:** an address goes through a proxy although it is local if (1) its origin is exactly the base URL of the Drift Lab served by *this* process, (2) its path starts with `/lab/`, and (3) the proxy's own address is `localhost`, `127.x.x.x` or `[::1]`. Without such a proxy in the list, the Lab is direct. stdio servers serve no Lab, so for them it is always direct.

## What the user sees
```
Settings › Proxies                                       [x] Send website visits through these proxies
  1 · 10.0.0.5:8080        abc***xyz  •••   Ready     last used 4 s ago    12 visits             [Remove]
  2 · proxy.example:8000   abc***xyq  •••   Paused, next try in 24 s       Login refused (407)   [Remove]
  3 · 127.0.0.1:8903       no login         Not used yet                                         [Remove]
  Add proxies, one per line   [ http://user:password@host:port                          ]        [Add]
  Test address  [ https://shop.example ]  [Test all]   1: works, 120 ms · 2: login refused · 3: works, 8 ms
  Connect directly to these hosts   [ intranet.example ]                                         [Save]
  States are this Studio's own. Agents that started their own unlatch server keep separate ones.
```
- Lines: `http://…` or `https://…` address, `host:port`, or `host:port:user:password`. One wrong line adds none; the text stays in the box and the message names only line number and reason. The same server and user name again replaces the password. SOCKS gets "SOCKS is not supported".
- **Test** opens a tunnel to the address and closes it; the site gets a connection but no request. A success ends the pause. The field starts with the first saved site that is not on localhost.
- Switching on needs one proxy; the last one cannot be removed while on ("Switch proxies off first").
- **Playground**, under the run status: `via 2 · proxy.example:8000`, or `1 · 10.0.0.5:8080 refused the connection → 2 · proxy.example:8000`, or `direct`. Nothing for a cached answer or with the list off.
- Agents and REST callers see neither the proxy nor its address; errors name none.

## Demonstration
`npm.cmd run demo:proxies` starts three small proxies on `127.0.0.1:8901` to `8903`, prints the three lines to paste, and one line per tunnel. Typing `1`, `2` or `3` and Enter stops or starts one.
1. Map `http://127.0.0.1:4321/lab/shop`, paste the lines, switch on. Run a tool three times: three proxies in turn, in Studio and in the terminal.
2. Stop the next one, run again: "2 refused the connection → 3", and 2 is paused in Settings. Start it: it returns by itself.
3. `/lab/auth` with a saved login: always the same proxy. Stop all three: a clear error, and the tool is unharmed.

They are fixtures for development, not part of the package, listen only on localhost and ask for the login `demo:demo`. They also reach public sites.

## Data changes
```ts
export interface StoredProxy { id: string; server: string; username?: string; password?: string }
export interface ProxySettings { enabled: boolean; direct: string[]; list: StoredProxy[] }
export type ProxyProblem = 'refused' | 'timeout' | 'login' | 'unreachable';
export interface ExitUse { proxy: string; problem?: ProxyProblem }
export interface PublicProxy {
  id: string; label: string; username?: string; hasPassword: boolean;
  visits: number; lastUsedAt?: string; pausedUntil?: string; lastProblem?: ProxyProblem;
}
export interface ProxyOverview { enabled: boolean; direct: string[]; proxies: PublicProxy[] }
```
- `AppSettings.proxies?: ProxySettings`, absent means off. `server` is `http://host:port`. User name **and** password are encrypted with `secretCrypto`, because some services use a key as user name. `id` is the first 12 hex characters of `sha256(server + "\n" + username)`.
- `PublicAppSettings` omits `proxies`. `maskSettings` copies every field with `...settings`, so it must take `proxies` out explicitly.
- `ExecutionResult.exits?: ExitUse[]`, 10 at most, `proxy` being the label `2 · host:port` or `direct`. `hideInResult` removes it; only the Studio invoke route adds it back.
- Nothing is stored in sites, so revisions and exports are unaffected.

**Export:** the exported server always connects directly and contains no proxy. Its README gains: "Requests go out directly. Proxies set in unlatch are not part of this export. With Node 24 or newer, `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` send them through one proxy."

## Limits
| What | Limit |
|---|---|
| Proxies / line / hosts to connect directly | 50 / 500 characters / 50 |
| Opening a tunnel | 5 s in all |
| Proxies tried per request | 3 |
| Pause | 30 s, doubling, 10 min at most |
| Tested at once | 10 |

## Approaches considered
| Approach | Trade-off |
|---|---|
| **One process-wide pool, asked where requests leave (chosen)** | Two HTTP functions and one browser function cover everything. Hidden state, like the shared browser and response cache today; the app created last in a process decides |
| A `proxies` option passed through every function | No hidden state, but some 25 places must pass it on, and each one forgotten is a silent direct request |
| A local relay that every request and browser uses as its proxy | One path for both; a second server inside the app, and it cannot tell a run or a login |

## Left out
SOCKS, a different pool per site, countries, weights, buying or checking proxy lists, choosing a proxy by hand for a run, sharing pauses between processes, CLI commands for the list, switching after a block.

## Calls made
- "Connect directly" is a host list, not a switch per site: it also works before a site is saved.
- A logged-in site whose proxy answers 502 stays there and reports it: the proxy works, so the address does not change.
- Requests without the login (robots, scripts) may use another proxy than the logged-in ones.
- A page opened directly loads all its parts directly.
- Known gap: a page that uses WebRTC can contact servers without the proxy. Chromium offers no setting for this per context.
- Host names are still looked up locally, so the local DNS server sees them.

## Open for the user
1. Should webhooks and AI calls use the proxies too? Default: no.
2. Should health checks use them? Default: yes, otherwise the site would see your own address after all. With paid proxies, checks cost traffic.

---

# Implementation plan
**Constraints:** no comments in `src/**`, `tests/**`, `scripts/**`; only `undici` is added; PowerShell 5.1 (`npm.cmd`, `;`); tests use local servers and made-up data only; build before the `dist/` tests; `tests/pillar3-ux.test.ts` "exports standalone portable MCP package…" already fails in this worktree. Plans 1 to 3 must be built; check names from `visibleBrowser.ts` and `sessionRecorder.ts` first. Find places by name, not line.

## Review focus
1. A password containing `@`, `:`, `%` or `é`, or a wrong line holding a password: works or is refused, and appears in no answer, error, log or plain file. (Tasks 1, 3)
2. All proxies dead: the site gets no request at all, from any sender including the browser and its fallback to HTTP; the tool is not repaired. (Task 2)
3. A 429 or 403 with two proxies: every repeat comes through the same one. (Task 2)
4. A public page that redirects to localhost, or loads something from it, while localhost is allowed. (Task 2)
5. Ten parallel requests while a proxy dies: one failure, a 30 s pause, all ten answered. (Tasks 1, 2)

## Task 1: Pool
**Files**
- Create: `src/server/proxy/proxyList.ts`, `src/server/proxy/proxyRotation.ts`, `src/server/proxy/proxyPool.ts`, `tests/helpers/localProxy.ts`, `tests/proxies.test.ts`
- Modify: `package.json`, `package-lock.json`, `desktop/package.json`, `desktop/package-lock.json` (`undici`, `engines`); `src/shared/{types,schemas}.ts`; `src/server/store/blueprintStore.ts`; `src/server/discovery/fetcher.ts` (export `assertSafeProxyHost(host: string): void`, which refuses `ALWAYS_BLOCKED_HOSTS` and link-local addresses, also IPv4-mapped)

**Interfaces**
- Store: `updateProxies(change: (current: ProxySettings) => ProxySettings): Promise<ProxySettings>` under the `settings` lock. `encryptSettingsForDisk` and `readSettingsDecrypted` handle both secrets; `updateSettings` leaves `proxies` alone.
- `proxyList.ts`, pure:
```ts
export interface Proxy { id: string; key: string; label: string; server: string; username?: string; password?: string; isLoopback: boolean }
export function parseProxyLines(text: string): { proxies: StoredProxy[] } | { errors: { line: number; reason: string }[] };
export function toProxies(list: StoredProxy[]): Proxy[];
export function connectsDirectly(hostname: string, direct: string[]): boolean;
```
  `key` includes the password and exists only in memory. In an address, user name and password are percent-decoded; in the colon form everything after the third colon is the password, as written.
- `proxyRotation.ts`, pure, time passed in:
```ts
export interface ProxyHealth { visits: number; failures: number; lastPick: number; lastUsedAt?: number; pausedAt?: number; pausedUntil?: number; lastProblem?: ProxyProblem }
export function rankProxies(proxies: Proxy[], health: Map<string, ProxyHealth>, choice: { now: number; loginHost?: string; keep?: string }): Proxy[];
export function notePick(health: Map<string, ProxyHealth>, key: string, now: number): void;
export function noteTunnel(health: Map<string, ProxyHealth>, key: string): void;
export function noteFailure(health: Map<string, ProxyHealth>, key: string, problem: ProxyProblem, startedAt: number, now: number): void;
```
  `rankProxies` drops paused ones. With `loginHost` it orders by hash, otherwise `keep` first, then smallest `lastPick` (a counter, not a time), then list order.
- `proxyPool.ts`:
```ts
export class ProxyError extends Error { readonly problem: ProxyProblem }
export class NoProxyError extends Error {}
export interface Target { url: URL; isLoopback: boolean; hasLogin: boolean }
export function useProxies(source: { store: Pick<BlueprintStore, 'getSettings'>; labOrigin?: string }): () => Promise<void>;
export function inRun<T>(job: () => Promise<T>): Promise<T>;
export function withExits(job: () => Promise<ExecutionResult>): Promise<ExecutionResult>;
export function throughPool<T>(target: Target, send: (proxy: Proxy | undefined) => Promise<T>): Promise<T>;
export function proxyFetch(proxy: Proxy): typeof fetch;
export function proxyForPage(target: Target): Promise<Proxy | undefined>;
export function playwrightProxy(proxy: Proxy, pageIsLoopback: boolean): { server: string; username?: string; password?: string; bypass?: string };
export function mayRequest(proxy: Proxy | undefined, target: Target, isMainNavigation: boolean): Promise<boolean>;
export function testProxies(url: URL): Promise<{ id: string; ms: number; problem?: ProxyProblem }[]>;
export function proxyOverview(settings: ProxySettings | undefined): ProxyOverview;
```
  - One undici `Pool` per proxy opens tunnels with `pool.connect({ path: 'host:port', headers, signal: AbortSignal.timeout(5000) })`; one `Agent` per proxy with a `connect` function that takes such a tunnel and, for HTTPS, passes it as `httpSocket` to `buildConnector`. Always send the port, and `proxy-authorization` as `Basic` when there is a user name, UTF-8. Destroy the socket when the answer is not 200.
  - The tunnel function records health itself, so a proxy that hangs is noticed even if the caller gave up earlier. `proxyForPage` and `testProxies` open one tunnel and close it.
  - `throughPool` looks for a `ProxyError` along `err.cause`; any other error is passed on unchanged. `ProxyError` and `NoProxyError` never contain an address or the original message.
  - `inRun` uses `AsyncLocalStorage`; inside a run it adds nothing. The run holds the current proxy and its `ExitUse` list. A login request ignores the run's proxy and then becomes it.
  - `useProxies` replaces the earlier source; the returned function closes the agents and clears the source if it is still its own. Agents of removed proxies are closed at the next decision.

`localProxy.ts`: `startLocalProxy(options?: { port?: number; login?: string; routes?: Record<string, number>; onTunnel?(target: string): void }): Promise<LocalProxy>` on 127.0.0.1. `routes` maps `shop.example:80` to a local port; other targets are opened as given. `LocalProxy { url; port; tunnels: string[]; mode: 'ok' | 'silent' | 'bad gateway'; stop(); start(); close() }`; `stop` also cuts open connections, `start` uses the same port.

- [ ] **Step 1: failing tests**
  - `reads the usual ways to write a proxy`: `http://u:p%40x@h.example:8000`, `h.example:8000`, `h.example:8000:u:a:b@%` (password `a:b@%`), `https://h.example`, `127.0.0.1:8901`, `http://KEY:@h.example:1`; blank lines ignored.
  - `names wrong lines without repeating them`: `socks5://u:SECRET1@h:1`, `http://169.254.169.254:80`, `http://h:1/path?SECRET2`, 51 proxies; errors have the line number, no `SECRET`.
  - `takes turns`: 6 picks among 3 give each twice; two picks without waiting give different ones.
  - `keeps a login on one proxy`: 20 hosts: same first choice for a reordered list and a fresh health map; removing a proxy changes only the hosts it served; a pause moves to the second, its end moves back.
  - `pauses longer each time`: 30, 60, 120, 240, 480, 600, 600 s; a tunnel resets to 30; ten failures with the same `startedAt` give one pause of 30 s; `unreachable` gives none; a changed password starts fresh.
  - `stores secrets encrypted`: neither user name nor password in any file of the data folder; both back from `getSettings`; `getPublicSettings` has no `proxies` key; two parallel `updateProxies` keep both additions; `updateSettings({ maxRetries: 1 })` keeps the list.
  - `opens a tunnel or says why not`: through `throughPool` and `proxyFetch` to `http://shop.example/`: `ok` gives 200, the site saw no `proxy-authorization`, `localProxy` saw `shop.example:80`; stopped, `silent`, wrong login and `bad gateway` as the only proxy give the four problems, `silent` within 7 s; 0 requests at the site.
  - `starts encryption inside the tunnel`: to `https://shop.example/` with a raw TCP fixture: the first byte after the tunnel is `0x16`, and the fixture sees `shop.example` but not the path.
- [ ] **Step 2: run** `npx.cmd vitest run tests/proxies.test.ts`. Expected: FAIL, modules not found.
- [ ] **Step 3: implement.** Run `npm.cmd install undici@^7.30.5` and check that `package-lock.json` keeps 7.30.5. Then that test with `tests/store.test.ts`, `tests/no-comments.test.ts` and `npm.cmd run typecheck`. Expected: PASS.
- [ ] **Step 4: commit** `feat(proxy): add a pool of rotating proxies`

## Task 2: Every sender
**Files**
- Modify: `src/server/discovery/{fetcher,headlessBrowser,actionRunner,discoverSite,publishedSources,visibleBrowser,sessionRecorder}.ts`, `src/server/app.ts`, `src/server/mcp/stdioRunner.ts`, `src/server/store/headerPrivacy.ts`, `src/cli/index.ts`
- Test: `tests/proxies.test.ts`

**Interfaces**
- `fetcher.ts`: `resolveSafeUrl(rawUrl, options): Promise<{ url: URL; isLoopback: boolean }>`, true if any resolved address is loopback; `assertSafeResolvedUrl` returns its `url`. In `fetchFollowingSafeRedirects` each hop goes through `throughPool`, with `fetchFn` for direct and `proxyFetch(proxy)` otherwise. `fetchPage` and `fetchBytes` run in `inRun`. `fetchPage` does not repeat after a `NoProxyError`; it returns `ok: false`, `statusCode: 0`, `transientError: true` and the message.
- `withPooledPlaywrightPage`: `proxyForPage` before `newContext`; the context gets `playwrightProxy`; the route handler aborts when `mayRequest` is false, and for the main page reports it as `UnsafeUrlError`, like a blocked address. `bypass` is `localhost,127.0.0.1,[::1]`, left out when the page itself is in the Lab.
- `discoverSite` and `readPublished` run in `inRun`; both tool executors (`createDefaultToolExecutor`, `createStdioToolExecutor`) in `withExits`. `hideInResult` sets `exits: undefined`.
- `openVisibleBrowser` gains `proxy?: ReturnType<typeof playwrightProxy>`. The recorder and `login` ask `proxyForPage` with `hasLogin: true`. If none works, recording answers 409 with the message; `login` prints it and exits with 1.
- `useProxies` is called in `createApp` (`labOrigin` from `options.baseUrl`; released in `close()`) and once in the CLI after the store is created.

- [ ] **Step 1: failing tests** (`lookupImpl` returns `93.184.216.34`; `shop.example` routes to a fixture server)
  - `changes nothing while off`: with a list but `enabled: false`, and without `proxies`, the fixture is reached directly; `exits` is undefined.
  - `spreads runs over the pool`: 6 `fetchPage` calls through 3 proxies give 2 tunnels each.
  - `switches when a proxy fails, not when the site answers`: first proxy stopped: one 200, the site saw one request, also for a POST; the site answering 429 with `maxRetries: 2`: three requests, all through one proxy; 403 gives one request.
  - `never goes out directly`: all proxies stopped; `fetchPage` (also with `useHeadless`), `fetchBytes`, `discoverSite`, `runActionTool`, `capturePickerSnapshot` and `runTier25EndpointRediscovery` all fail; 0 requests at the site.
  - `does not repair a tool because of a proxy`: `executeTool` with all stopped gives `errorKind: 'transient_http'`, no `healEvent`, same version; the error contains no host or port of a proxy.
  - `keeps a login on its proxy`: 5 runs with a `cookie` header use one proxy, a page with `storageState` the same one; stopping it moves them to one other; with `bad gateway` there is no move.
  - `opens a page through one proxy`: a page with a script, an image and a `fetch` shows tunnels at one proxy only.
  - `keeps localhost out`: a public page redirecting to `http://127.0.0.1:<port>/`, with `allowLocalhost`: over HTTP the local server is reached directly; in the browser it is blocked; a public page loading an image from it: blocked; a name resolving to 127.0.0.1: direct.
  - `lets only the Lab through`: `createApp` with `baseUrl` on its real port and a loopback proxy: `/lab/shop` through the proxy; `/health`, the same path on another port, and the Lab with only a non-loopback proxy in the list: direct.
  - `obeys the direct list`: `shop.example` listed: `www.shop.example` is direct, `badshop.example` is not; a page on it redirecting to `other.example` stops with the message.
  - `survives a proxy dying under load`: 10 parallel runs over 2 proxies, one stopped: ten 200s, its pause is 30 s.
  - `leaves webhooks and AI calls alone`: with all proxies stopped, `sendDriftWebhook` and `callLlmChatTurn` reach their local fixtures.
  - `notices changes made elsewhere`: a second store on the same folder adds a proxy and switches on; the next request uses it.
  - `covers the command line`: `unlatch discover http://shop.example/` as a child process, started with `--import` of a file in the test's temporary folder that replaces `dns.promises.lookup`: through a working proxy it saves the site; with the proxy stopped it exits with an error that names no proxy address.
  - `records at the login's exit`: the recorder with a headless `openBrowser` uses the proxy that a later `fetchPage` with the cookie uses; all stopped gives 409.
- [ ] **Step 2: run** `npx.cmd vitest run tests/proxies.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: implement**, then `npm.cmd run build ; npm.cmd test` and `npm.cmd run typecheck`. Expected: only the known pillar3-ux failure remains.
- [ ] **Step 4: commit** `feat(proxy): send website visits through the pool`

## Task 3: Studio and demonstration
**Files**
- Create: `src/web/components/ProxySettings.tsx`, `scripts/demo-proxies.ts` (uses `tests/helpers/localProxy.ts`)
- Modify: `src/server/routes/apiRouter.ts`, `src/web/api/client.ts`, `src/web/components/{SettingsPanel,ToolPlayground}.tsx`, `src/server/export/portableExporter.ts` (`buildExportReadme`), `package.json` (`demo:proxies`: `tsx scripts/demo-proxies.ts`), `README.md`
- Test: `tests/proxies.test.ts`, `tests/ui-e2e.test.ts`

**Interfaces**

| Route (all behind the existing login) | Body | Answer | Client |
|---|---|---|---|
| `GET /api/proxies` | | `ProxyOverview` | `getProxies()` |
| `POST /api/proxies` | `{ text: string }` | `ProxyOverview`; 400 `{ error, errors }` | `addProxies(text)` |
| `PUT /api/proxies` | `{ enabled?: boolean; direct?: string[] }` | `ProxyOverview`; 409 when the list is empty | `updateProxies(patch)` |
| `DELETE /api/proxies/:id` | | `ProxyOverview`; 404; 409 for the last one while on | `removeProxy(id)` |
| `POST /api/proxies/test` | `{ url: string }` | `{ results, overview }`; 400 for a localhost address outside the Lab, 403 for a private one | `testProxies(url)` |

- User names are shown with `maskApiKey`. There is no MCP tool, `v1` route or OpenAPI entry for proxies.
- `handleToolInvocation` adds `exits` back only when `fromV1Alias` is not set.
- `ProxySettings: React.FC<{ onToast(tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string): void }>`, drawn in `SettingsPanel` outside its form, with its own buttons. It reads the overview every 3 s while shown, without touching text being typed. Texts per problem: "Connection refused", "No answer within 5 s", "Login refused (407)", "Cannot reach this site".

- [ ] **Step 1: failing tests** in `tests/proxies.test.ts` through a real app and the Lab
  - `manages the list over the API`: add, duplicate with a new password (one entry), switch on, remove; both 409 cases; a wrong line adds none.
  - `never shows a secret`: with marker texts as user name and password, run a tool, fail a tool, test, and read `/api/proxies`, `/api/settings`, the REST `v1` answer, OpenAPI, MCP `tools/call` and `spec`, the export and captured console output: no marker, and neither `exits` nor a proxy's port outside `/api/proxies` and the Studio invoke route.
  - `tests without a request`: works, wrong login and stopped are told apart; the site logged 0 requests; a success ends the pause; `http://127.0.0.1:1/` gives 400.
  - `exports a direct server`: the README has the sentence; no file names a proxy.
- [ ] **Step 2: failing browser tests** in their own `describe` with their own app, created with `baseUrl` on its real port
  - `shows rotation and failover`: paste 3 proxies, switch on, run a Lab tool three times: three labels; stop the next one, run: "refused the connection →"; Settings shows it as Paused; start it and press Test all: Ready.
  - `says when none works`: all stopped: the message appears and the tool's version is unchanged.
  - `keeps a wrong list in the box`: line number shown, text kept, nothing saved.
  - `fits 390x844` with a host of 60 characters, using the existing overflow helper.
- [ ] **Step 3: run** `npm.cmd run build ; npx.cmd vitest run tests/proxies.test.ts tests/ui-e2e.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 4: implement** with components from `ui.tsx`. Describe the feature, its rules and the demonstration in the README. Then `npm.cmd run build ; npm.cmd test` and `npm.cmd run typecheck`. Expected: only the known pillar3-ux failure remains.
- [ ] **Step 5: check by hand** the three demonstration steps with `npm.cmd run demo:proxies`, then map one `https://` documentation site through the same proxies, since no test opens a real HTTPS page.
- [ ] **Step 6: commit** `feat(studio): manage proxies and show which one served a run`

Map cards belong to the documentation task that follows all features.
