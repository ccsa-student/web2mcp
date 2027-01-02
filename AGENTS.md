# web2mcp — Agent Entry Point

`web2mcp` turns any website into a self-healing **MCP server** (Streamable HTTP & stdio), **REST API** (`/api/v1/:slug/:toolName`), and **OpenAPI 3.1** spec, with a tree of pages per site that users and agents can grow, a built-in Drift Lab and a Studio UI.

## Where Everything Lives

- `src/shared/` — Shared TypeScript types (`types.ts`), Zod schemas (`schemas.ts`), and small rules that server and Studio share (`siteTree.ts`, `robots.ts`, `capturedApis.ts`, `headerNames.ts`, `requests.ts`, `prices.ts`, `commands.ts`, `npmPackage.ts`)
- `src/server/` — Express app, discovery/ranking, Visual Field Picker, standalone portable exporter, multi-tier DOM/JSON healing (`healPolicy` auto/propose/off, before/after samples, response cache), live SSE `StudioEventBus`, MCP (Standard + optional Code Mode sandbox), OpenAPI, store, security, watchdog, Drift Lab
  - `growth/` — Page tree: grouping links, exploring a branch, proposals, refreshing a stored site, robots.txt policy
  - `discovery/` — also the three sources of suggested APIs: published files, recorded sessions, scripts
  - `proxy/` — Rotation, pauses and tunnels for the user's own HTTP proxies
  - `archive/` — Reading a tool from the Internet Archive copy of a page
  - `requests/` — Asking first: a tool that changes a site waits for the user's yes and is sent once
- `src/cli/` — CLI binary (`serve`, `discover`, `mcp`, `export`, `login`, `serve-mcp`, `check`, `invoke`, `doctor`, `list`, `status`, `install`)
- `src/web/` — React + Vite + Tailwind Studio UI (Command Palette `Ctrl+K`, Map tab with agent growth and Suggested APIs, Requests tab, Settings for proxies, robots.txt and answering in the AI app, Visual Field Picker with Parent/Child/Undo nudge, Export Standalone MCP `.zip`, Code Mode Playground runner, Heal Policy & pending proposal approval with before/after sample diffing, per-tool Cache TTL & Bypass Cache, live SSE `/api/events` updates)
- `scripts/` — Live benchmark harness (`eval-live.ts`), the code of the 70-site benchmark (`benchmark.ts`, `benchmark-grade.ts`, `benchmark-page.ts`), the offline repair benchmark (`benchmark-repair*.ts`), unified dev launcher (`dev-all.ts`), and three local proxies to try rotation with (`demo-proxies.ts`)
- `tests/` — Vitest suite (unit, HTTP/MCP protocol, headless SPA, V3 pillars, Pillar 3 UX, QoL + Code Mode, Healing Trust & Guardrails, Drift Lab, page tree and growth, published files, session recording, script search, proxies, asking first, list discovery, list fields, page encodings, written dates, non-Latin text, tables, field names, sale and written prices, merged rows, several pages, archived copies, quiet changes, answer trust, empty searches, removed items, benchmark grading and page reading, repair grading, UI E2E, zero-comments guard)
- `benchmark/` — What 70 live sites should give, how to run and judge the benchmark, and how good repairs are today (`repair-results.txt`)
- `docs/` — Specs and plans that past features were built from (not kept up to date; the map is)
- `desktop/` — Electron app around the built server and Studio, released by `.github/workflows/release-desktop.yml` once `test.yml` next to it passes
- `map/` — ICM System Map (nouns, verbs, and change-impact index)
- `data/` — Runtime JSON persistence store (gitignored except `.gitkeep`)

## Where to Go

| Task | Start here |
|---|---|
| Understand the system, clusters, and product-vs-code names | [map/AGENTS.md](map/AGENTS.md) |
| Check what a planned edit will hit (and outside consumers) | [map/effects/CONTEXT.md](map/effects/CONTEXT.md) |
| Browse object (noun) cards | [map/objects/CONTEXT.md](map/objects/CONTEXT.md) |
| Trace end-to-end flows (verb cards) | [map/processes/CONTEXT.md](map/processes/CONTEXT.md) |
| Measure whether a discovery change helps on live sites | [benchmark/CONTEXT.md](benchmark/CONTEXT.md) |
| Measure whether a healing change helps | [benchmark/CONTEXT.md](benchmark/CONTEXT.md) |
| Map conventions, universes, and verification commands | [map/CONTEXT.md](map/CONTEXT.md) |

## Hard Invariants

1. **Zero code comments**: `tests/no-comments.test.ts` fails if any comment exists in `src/**`, `tests/**`, `scripts/**`, or root JS/TS config files (`vite.config.ts`, `vitest.config.ts`, `tailwind.config.js`, `postcss.config.js`). Markdown under `map/**` and copied Python scripts in `map/_tools/` are exempt.
2. **Generated indexes**: Never hand-edit `map/**/_index.md`; rebuild with `python -I map/_tools/index.py <folder>`.
3. **Windows PowerShell 5.1**: Use `npm.cmd` / `npx.cmd` and `;` instead of `&&`/`||`.

## Key Commands

- Run unified dev server + Vite: `npm.cmd run dev:all`
- Build server + Studio UI: `npm.cmd run build`
- Typecheck server + web: `npm.cmd run typecheck`
- Run full test suite: `npm.cmd test`
- Start three local proxies to try rotation with: `npm.cmd run demo:proxies`
- Run live public site eval harness: `npm.cmd run eval:live -- --max-sites 6`
- Run the 70-site benchmark, or one category or site of it: `npm.cmd run benchmark -- --only "company blogs" --json-out data/benchmark.json`
- Check zero-comments guard: `npx.cmd vitest run tests/no-comments.test.ts`
- Verify map links: `python -I map/_tools/links.py .`
- Measure repairs on changed pages, offline: `npm.cmd run benchmark:repair` (add `-- --record` to save the numbers)

## Publishing to npm (owner only, not done yet)

The package is `unlatch`; the command stays `web2mcp` (`unlatch` is a second name for it, so that `npx unlatch` works). While `NPM_PACKAGE_PUBLISHED` in `src/shared/npmPackage.ts` is `false`, nothing shows an npx command. First publish:

1. `npm login`
2. `npm view unlatch` must answer "not found" (E404). If someone else has the name, stop: choose another one in `package.json`, the lock file, `bin` and `NPM_PACKAGE_NAME`.
3. Set `NPM_PACKAGE_PUBLISHED` to `true`. In README.md, replace the whole "Install from Source" section with an "Install from npm" section holding `npm install -g unlatch`, `web2mcp serve --open` and, to run without installing, `npx -y unlatch mcp <url>`; change the link to it under "Instant MCP CLI" too. Do not push yet.
4. `npm publish` (it builds first).
5. If it worked, push. If it failed, undo step 3.
