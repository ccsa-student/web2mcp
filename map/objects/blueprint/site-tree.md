---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/shared/siteTree.ts
description: Branches of a site (groups of similar pages) with their state, on/off switch and proposed tools, shown on the Map tab
---

# SiteTree

The **Map** of a site (code: `SiteBlueprint.tree`, a list of `SiteBranch`) holds one **branch** for each group of pages that share an address pattern, such as `/item/{slug}`.

## Why this shape

A site can have thousands of pages but only a few kinds of page. Grouping addresses by pattern gives one tool with a page input instead of one tool per page. The tree is a flat list with `parentId`, so that a branch can be changed or removed without rewriting its parents. A tool names its branch in `ToolSpec.branchId`; a tool without one belongs to Home, so sites from before the tree keep working.

## Shape

- Place: `id`, `parentId` (missing only on Home), `pattern`, `depth`, `samples` (at most 10 example addresses), `linkCount`
- State: `unexplored` | `pending` | `live` | `duplicate` | `empty` | `failed` | `skipped` | `split`. Home starts `live`. `skipped` marks addresses that perform an action, such as `/logout`, `/buy/3` or `?action=close`: they are never opened by exploring, health checks or linked items. The rules are in `src/server/growth/linkPatterns.ts` and their words in `src/server/growth/actionWords.ts`. A word inside a longer name does not count (`/buying-guide`, `/purchase-orders`), but a name that starts with one, such as `/delete-old-files`, does. `split` means that the pages differ too much for one tool, so the branch got children
- Switch: `enabled`. The tools of a switched-off branch are hidden from agents, `/api/v1`, OpenAPI and exports; its children have their own switch
- Result: `proposedTools` and `sampleItems` (from the proposal), `contentKeys` (to notice the same content at two places), `landedUrl`, `duplicateOf`, `grownBy`, `exploredAt`, `error`
- Limits (`TREE_LIMITS`): 3 levels, 60 branches, 25 explored branches per site, 10 explored by agents per hour; a sitemap adds at most 20 branches and none beyond 45

Citations: `src/shared/types.ts:147-174`, `src/shared/schemas.ts:145`, `src/shared/schemas.ts:156`, `src/shared/siteTree.ts:4-11`, `src/shared/siteTree.ts:28-36`, `src/server/growth/treeBuilder.ts:13`, `src/server/growth/treeBuilder.ts:32-54`, `src/server/growth/treeBuilder.ts:67-98`

## Connected to

- **owns:** the proposed [tool-spec.md](tool-spec.md) entries of a pending branch
- **owned-by:** [site-blueprint.md](site-blueprint.md) (`tree`)
- **joins:** [tool-spec.md](tool-spec.md) (by `branchId`), [blueprint-revision.md](../healing/blueprint-revision.md) (`source: 'growth'`)
- **looks-like-but-is-not:** `SiteBlueprint.capturedApis` ([captured-api-endpoint.md](captured-api-endpoint.md)): a branch is a group of pages, a suggestion is one API address.

## If you change this

- **Hits:** `src/server/growth/treeBuilder.ts`, `src/server/growth/linkPatterns.ts` (pattern and action-link rules), `src/server/growth/actionWords.ts` (the action words), `src/server/growth/siteGrower.ts`, `src/server/mcp/explorePage.ts`, every caller of `liveTools` (`src/server/mcp/mcpServerFactory.ts:268`, `src/server/mcp/codeModeSandbox.ts:126`, `src/server/openapi/generator.ts:111`, `src/server/export/portableExporter.ts:3667`, `src/server/routes/apiRouter.ts:326`, `src/server/watchdog/scheduler.ts:141`), `src/web/components/SiteMap.tsx`, `tests/site-tree.test.ts`, `tests/site-growth.test.ts`
- **Does not hit:** `src/server/healing/tier2Synthesizer.ts` (repairs a tool, whichever branch it is on)

## Surfaces

| Surface | Role |
|---|---|
| `discoverSite` (`src/server/discovery/discoverSite.ts:600`) | writes the first tree from the links of the home page |
| `refreshSite` (`src/server/growth/siteRefresh.ts:23`) | adds newly found branches when the command line refreshes the site; stored ones stay as they are |
| `siteGrower.ts` | grows, approves, switches and removes branches |
| `SiteMap.tsx`, `BranchTree.tsx`, `BranchDetails.tsx` | show the Map tab |
| `explore_page` (`src/server/mcp/explorePage.ts:42`) | lists the branches for agents |

## See

- Process: [../../processes/grow-site.md](../../processes/grow-site.md)
- Source: `src/shared/siteTree.ts`, `src/server/growth/treeBuilder.ts`
