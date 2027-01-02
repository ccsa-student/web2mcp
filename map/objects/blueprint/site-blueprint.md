---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/shared/types.ts
description: Top-level discovered site record holding tools, page tree, origin, status, version, and captured APIs
---

# SiteBlueprint

A **Site** (code: `SiteBlueprint`) is the top-level versioned contract for a website, owning its discovered tools, its tree of pages, captured and suggested APIs, structured data summary, and health metadata.

## Why this shape

Separating site-level identity (`id`, `slug`, `origin`, `headers`, `useHeadless`) from per-tool extraction recipes (`tools[]`) allows concurrent healing of individual tools via `updateSiteToolAtomic` without overwriting sibling tools or origin-scoped header rules.

## Shape

- Identity & routing: `id`, `slug`, `name`, `url`, `origin`, `status` (`SiteStatus`; `degraded` while a tool has `needsLook`), `version` (monotonic integer)
- Execution flags: `allowLocalhost`, `useHeadless`, `renderedWithHeadless`, `requiresAuth`, `mcpCodeMode`, `healPolicy?: 'auto' | 'propose' | 'off'` (defaults to `'auto'`), `agentGrowth?: 'propose' | 'auto' | 'off'` (defaults to `'propose'`), `headers` (scoped strictly to `origin`)
- Owned collections: `tools: ToolSpec[]`, `capturedApis?: CapturedApiEndpoint[]`, `structuredData?: StructuredDataSummary`, `tree?: SiteBranch[]` (missing on sites from before the tree)
- `removedTools?: string[]`: names of Home tools the user renamed or deleted, which a refresh from the command line does not add again. Not in exports or the `spec` resource
- Last readings: `published?: PublishedSources` (robots.txt rules, sitemap and API description), `scripts?: ScriptSearch`
- Timestamps: `createdAt`, `updatedAt`, `lastCheckedAt`, `lastHealedAt`, `lastError`

Citations: `src/shared/types.ts:3`, `src/shared/types.ts:270-299`, `src/shared/schemas.ts`

## Connected to

- **owns:** [site-tree.md](site-tree.md), [tool-spec.md](tool-spec.md), [captured-api-endpoint.md](captured-api-endpoint.md)
- **owned-by:** [blueprint-store.md](../runtime/blueprint-store.md) (`data/sites.json`)
- **joins:** [blueprint-revision.md](../healing/blueprint-revision.md) (by `siteId` + `version`), [heal-event.md](../healing/heal-event.md) (by `siteId`)
- **looks-like-but-is-not:** [blueprint-revision.md](../healing/blueprint-revision.md) — a revision is an immutable historical snapshot of a `SiteBlueprint`, never mutated in place.

## If you change this

- **Hits:** `src/shared/schemas.ts:246` (`siteBlueprintSchema`), `src/server/store/blueprintStore.ts:560` (`saveSite`, `updateSiteToolAtomic`, `mutateSite`), `src/server/openapi/generator.ts`, `src/server/mcp/mcpServerFactory.ts:633`, `src/web/components/BlueprintInspector.tsx`
- **Does not hit:** `src/server/healing/tier2Synthesizer.ts` or `src/server/healing/jsonHealer.ts` (those operate on `ToolSpec` and `FieldRecipe`, not top-level site metadata)

## Surfaces

| Surface | Role |
|---|---|
| `discoverSite` (`src/server/discovery/discoverSite.ts:186`) | writes initial v1 blueprint |
| `apiRouter` (`src/server/routes/apiRouter.ts:505`) | reads / creates / patches / deletes |
| `mcpServerFactory` (`src/server/mcp/mcpServerFactory.ts:633`) | reads tools & exposes `site://<slug>/spec` |
| `BlueprintInspector.tsx` (`src/web/components/BlueprintInspector.tsx`) | reads & triggers tool edits/promotions |

## See

- Source: `src/shared/types.ts`
- Schema: `src/shared/schemas.ts`
