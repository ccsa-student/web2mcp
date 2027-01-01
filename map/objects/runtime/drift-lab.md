---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-01
branch: main
entity: src/server/lab/driftLabRouter.ts
description: Built-in 3-site mutating test harness (/lab/shop, /lab/jobs, /lab/spa) across versions v1-v4
---

# DriftLab

**Drift Lab** (code: `DriftLabController`, factory `createDriftLabController`) is an in-memory Express router serving three deterministic demo sites (`shop`, `jobs`, `spa`) that mutate across `v1`–`v4` to exercise discovery, pagination, JSON API promotion, Tier 1/2/2.5/3 self-healing, and honest maintenance failure.

## Why this shape

Testing self-healing against live third-party websites is flaky and non-reproducible. Mounting `/lab/shop`, `/lab/jobs`, and `/lab/spa` directly inside `createApp` lets users in the Studio UI and Vitest suites deterministically trigger hashed classes (`v2`), structural rewrites / moved XHR endpoints (`v3`), and maintenance responses (`v4`) on demand.

## Shape

- Modular files (< 550 LOC each): `driftLabRouter.ts` (router/controller), `labFixtures.ts` (catalog/jobs/gadgets/auth fixtures), `labTemplates.ts` (shop & jobs HTML), `labSpaAndAuthTemplates.ts` (SPA JS shell + `/lab/auth` login/catalog HTML)
- Sites (`LabSite` + Auth Lab):
  - `/lab/shop`: Northstar Gear Store — 16 products across 2 pages (`<nav class="pagination">`), `v1` cards -> `v2` hashed classes -> `v3` table rewrite -> `v4` maintenance
  - `/lab/jobs`: Beacon Tech Jobs — `v1` table -> `v2` hashed table -> `v3` card grid -> `v4` maintenance
  - `/lab/spa`: Pulse Tech Hub JS SPA — minimal `<div id="spa-root">` shell with interactive `button[data-action="load-featured"]`, `/lab/spa/api/catalog`, `/lab/spa/api/v2/items`, `POST /lab/spa/graphql` (`v1` `data.gadgets.edges`, `v2` `data.catalog.nodes`, `v3` 2-page cursor pagination, `v4` maintenance), and `/lab/spa/api/protected?auth=required` (`401`)
  - `/lab/auth`, `/lab/auth/login`, `/lab/auth/api/items`: cookie-gated (`lab_session=valid-token`) HTML & JSON endpoints for Session Vault & `auth_expired` testing
- Not part of the lab: robots.txt, a sitemap or an API description, so **Check published files** finds nothing here
- Controller API: `router`, `getLabState()`, `getSiteState(site)`, `setLabVersion(site, version)`, `getLabRawHtml(site, version)`

Citations: `src/shared/types.ts:534-549`, `src/server/lab/driftLabRouter.ts:49-55`, `src/server/lab/driftLabRouter.ts:129-516`

## Connected to

- **owns:** in-memory `versions` map for `shop`, `jobs`, `spa`
- **owned-by:** `createApp` (`src/server/app.ts:154`, mounted at `/lab`)
- **joins:** `apiRouter.ts:1547-1579` (`GET|POST /api/lab/state`, `GET /api/lab/preview/:site/:version`)
- **looks-like-but-is-not:** [site-blueprint.md](../blueprint/site-blueprint.md) — Drift Lab is the *target website* being scraped; discovering `/lab/shop` produces a `SiteBlueprint` stored in `BlueprintStore`.

## If you change this

- **Hits:** `tests/e2e-drift-lab.test.ts`, `tests/headless-spa.test.ts`, `tests/json-api-promotion.test.ts`, `tests/ui-e2e.test.ts`, `src/web/components/DriftLabPanel.tsx`
- **Does not hit:** `src/server/store/blueprintStore.ts` (state is ephemeral in memory) or `src/server/middleware/security.ts` (`/lab/*` is intentionally unauthenticated)

## Surfaces

| Surface | Role |
|---|---|
| `src/server/app.ts:235` | mounts `/lab` without `authMiddleware` |
| `apiRouter.ts:1547-1579` | exposes `/api/lab/state` & `/api/lab/preview/:site/:version` |
| `DriftLabPanel.tsx` | switches `v1`–`v4` and previews raw HTML |
| Vitest suites (`e2e-drift-lab`, `headless-spa`, `json-api-promotion`, `ui-e2e`) | drives deterministic drift scenarios |

## See

- Source: `src/server/lab/driftLabRouter.ts`
- Tests: `tests/e2e-drift-lab.test.ts`
