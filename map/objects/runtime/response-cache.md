---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/healing/responseCache.ts
description: Bounded in-memory LRU and per-tool TTL response cache keyed by site, version, tool, session presence, and sorted params
---

# ToolResponseCache

A **Tool Response Cache** (code: `ToolResponseCache`, singleton `toolResponseCache`, factory `createToolResponseCache`) caches successful non-action `ExecutionResult` responses in memory for up to `ToolSpec.cacheTtlSeconds` (`0`–`3600` seconds) with bounded LRU eviction (`DEFAULT_RESPONSE_CACHE_MAX_ENTRIES = 200`).

## Why this shape

Repeated agent or playground tool invocations against unchanged pages waste latency and upstream bandwidth; keying entries by `siteId`, `siteVersion`, `toolName`, session state (`session` vs `anon`), and canonicalized `params` while returning deep clones ensures zero cross-caller mutation, zero anonymous/authenticated cache leakage, and instant invalidation whenever a site is edited, healed, approved, rolled back, or has its session changed.

## Shape

- Constants & key builder: `DEFAULT_RESPONSE_CACHE_MAX_ENTRIES = 200`, `buildResponseCacheKey({ siteId, siteVersion, toolName, params, hasSession })`
- Kept rows already hold the price amounts. An empty search that still needs its test is not kept. Test searches have a cache of their own for 10 minutes (`emptySearch.ts`)
- Methods: `get(key)` (TTL check, LRU recency promotion, returns deep-cloned `{ result, ageMs }`), `set(key, result, ttlSeconds)` (prunes expired entries, evicts oldest LRU key when at `maxEntries`), `invalidateSite(siteId)`, `clear()`, `size()`
- Default instance: `toolResponseCache` (used by `executeTool`, `apiRouter`, and `blueprintStore.approvePendingHeal`)

Citations: `src/server/healing/responseCache.ts:3-136`, `src/server/healing/healingEngine.ts:434-458`

## Connected to

- **owns:** transient in-memory `CacheEntry` map (never persisted to disk)
- **owned-by:** process runtime (`src/server/healing/responseCache.ts`)
- **joins:** [tool-spec.md](../blueprint/tool-spec.md) (`cacheTtlSeconds`), [execution-result.md](../healing/execution-result.md) (`cached`, `cacheAgeMs`), [site-blueprint.md](../blueprint/site-blueprint.md) (invalidated by `siteId`)
- **looks-like-but-is-not:** [blueprint-store.md](blueprint-store.md) — `ToolResponseCache` is ephemeral runtime caching for extracted payloads, whereas `BlueprintStore` persists versioned blueprints and audit logs to disk.

## If you change this

- **Hits:** `src/server/healing/healingEngine.ts:434` (`executeTool` cache lookup, write, and heal invalidation), `src/server/healing/jsonApiExecutor.ts`, `src/server/store/blueprintStore.ts:886` (`approvePendingHeal`), `src/server/routes/apiRouter.ts` (`skipCache` forwarding + invalidation on site/tool/rollback/session mutations), `src/web/components/BlueprintInspector.tsx`, `src/web/components/ToolPlayground.tsx`, `tests/healing-trust.test.ts`
- **Does not hit:** `src/server/discovery/discoverSite.ts` or `src/server/healing/actionExecutor.ts` (`action` tools never read or write the response cache)

## Surfaces

| Surface | Role |
|---|---|
| `executeTool` (`src/server/healing/healingEngine.ts:434`) | reads on `!skipCache && !dryRun`, writes on success, neither for an approved run, invalidates on heal |
| `apiRouter.ts` / `blueprintStore.ts` | calls `invalidateSite(siteId)` on site/tool/session/rollback/approval changes |
| `BlueprintInspector.tsx` | configures `ToolSpec.cacheTtlSeconds` (`0`–`3600`s) and shows `Cache <N>s` badge |
| `ToolPlayground.tsx` | exposes `Bypass Cache` (`skipCache`) toggle and `Cached (<N>ms old)` badge |

## See

- Source: `src/server/healing/responseCache.ts`
- Process: [execute-and-heal.md](../../processes/execute-and-heal.md)
