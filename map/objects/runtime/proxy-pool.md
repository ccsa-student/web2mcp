---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-01
branch: main
entity: src/server/proxy/proxyPool.ts
description: Rotation of website visits over the user's own HTTP proxies, with pauses for broken ones and no silent direct visit
---

# ProxyPool

**Proxies** (code: `ProxySettings` in `settings.json`, `throughPool` and `proxyForPage` at run time) spread the visits to websites over a list of HTTP proxies that the user entered.

## Why this shape

A run must look like one visitor, so it keeps one proxy; the next run takes the one that has rested longest. Only trouble with the proxy moves a visit or a later run to another one. Any answer of the site, also a `403`, `429` or CAPTCHA page, is reported and never causes a switch: rotation must not become a way around a refusal. If no proxy works, the visit fails with `NoProxyError` instead of going out directly, because the user would not notice.

## Shape

- Stored: `enabled`, `direct` (hosts to open without a proxy), `list` of `StoredProxy` (`id`, `server`, `username?`, `password?`), at most 50. User names and passwords are encrypted on disk
- `http://` and `https://` proxies only, no SOCKS
- Health, per process and never stored. Refused, timed out or wrong login: pause of 30 s, doubling to 10 min. `unreachable` (the proxy answers but cannot reach the site): no pause, and the next proxy is tried unless the visit carries a login
- Dropped connections without any answer, counted for plain fetches and not for headless pages: three different sites in a row pause the proxy for all sites (`dropped`). Three visits in a row to the same site only put it last for that site for 30 s, also when signed in
- One visit tries at most 3 proxies. A visit with a login chooses its proxy by host name, so that a session keeps its address
- `ExecutionResult.exits`: which proxy served a run, and which failed before it; given to Studio only

Citations: `src/shared/types.ts:478-513`, `src/server/proxy/proxyList.ts:5`, `src/server/proxy/proxyRotation.ts:4-7`, `src/server/proxy/proxyRotation.ts:92-131`, `src/server/proxy/proxyPool.ts:29-30`, `src/server/proxy/proxyPool.ts:212-244`, `src/server/store/blueprintStore.ts:431-434`

## Connected to

- **owns:** the health map and the open tunnels
- **owned-by:** [app-settings.md](app-settings.md) (`proxies`); switched on per process by `useProxies` (`src/server/app.ts:143`, `src/cli/index.ts:157`)
- **joins:** [execution-result.md](../healing/execution-result.md) (`exits`, set by `withExits`)
- **looks-like-but-is-not:** the loopback relay (`openRelay`, `src/server/proxy/proxyPool.ts:306`), a small local proxy that lets one headless page use the chosen proxy. It is not part of the list.

## If you change this

- **Hits:** `src/server/discovery/fetcher.ts:536` (page fetches and file reads), `src/server/discovery/headlessBrowser.ts:798` (headless pages), `src/server/discovery/sessionRecorder.ts` (recording window), `src/cli/index.ts:262` (`web2mcp login`), `src/server/routes/apiRouter.ts:1461-1534`, `src/web/components/ProxySettings.tsx`, `src/web/components/ToolPlayground.tsx`, `scripts/demo-proxies.ts`, `tests/proxies.test.ts`
- **Does not hit:** `src/server/watchdog/webhookNotifier.ts`, AI provider calls, exported servers and `scripts/eval-live.ts`: these always connect directly

## Surfaces

| Surface | Role |
|---|---|
| **Settings > Proxies** (`ProxySettings.tsx`) | add, switch on, test, list direct hosts |
| `/api/proxies`, `/api/proxies/test` | the same over HTTP; user names masked, passwords never returned |
| Playground (`ToolPlayground.tsx`) | shows `via <proxy>` and the proxies that failed in a run |
| `npm.cmd run demo:proxies` | three local proxies to try it with the Drift Lab |

## See

- Source: `src/server/proxy/proxyPool.ts`, `src/server/proxy/proxyRotation.ts`, `src/server/proxy/proxyList.ts`
- Tests: `tests/proxies.test.ts`
