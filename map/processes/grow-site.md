---
type: process
universe: live
status: verified
verified: 2027-01-01
branch: main
description: Explore one branch of a site's tree for a user or an agent, propose tools for it, and make them live after approval
consumes: [../objects/blueprint/site-tree.md, ../objects/blueprint/site-blueprint.md, ../objects/runtime/app-settings.md, ../objects/runtime/session-vault.md]
produces: [../objects/blueprint/site-tree.md, ../objects/blueprint/tool-spec.md, ../objects/healing/blueprint-revision.md]
---

# grow-site

Opens a few example pages of one branch, builds a tool that fits them, and stores it as a proposal that a user approves.

## Input → Movement → Output

Input: a site and a branch (id, pattern or full address), from **Grow** on the Map tab or from the MCP tool `explore_page`.
Movement: `createSiteGrower` runs one job at a time per site, checks the limits, discovers the example pages, builds tools with a page input, runs the main tool on each example and compares the answers with what the site already has.
Output: a branch in state `pending` with tools and sample items, or `duplicate`, `empty`, `failed` or `split`. Approval moves the tools into `site.tools`. Each stored change is a `growth` revision.

## Why this shape

An agent that can add its own tools could wander through a whole site or go live with a wrong tool. So agents work under stricter rules than the user, a proposal cannot be called before approval, and limits count per site. Tools are tried on real examples before anyone sees them, because a tool that fits one page often fails on the next.

## Steps

1. Start: `POST /api/sites/:slug/tree/:branchId/grow` (`src/server/routes/apiRouter.ts:924`) for the user, `runExplorePage` (`src/server/mcp/mcpServerFactory.ts:227`) for an agent. `explore_page` without input lists the branches (`src/server/mcp/explorePage.ts:42`). It is offered in both MCP modes unless `agentGrowth` is `off` (`src/server/mcp/mcpServerFactory.ts:286-293`).
2. A site from before the tree is mapped first (`mapHome`, `src/server/growth/siteGrower.ts:419`): links of the home page, then robots.txt, sitemap and API description.
3. `needsExploring` (`src/server/growth/siteGrower.ts:552-582`) answers from the store if the branch was explored before. It refuses action addresses, a branch whose parent is neither live nor split, more than 25 explored branches, and more than 10 by agents within an hour. Agents wait an hour before they retry a failed branch.
4. With `respectRobots` on, agents are refused branches that robots.txt disallows (`src/server/growth/siteGrower.ts:566`) and every address on the way is checked (`robotsCheck`, `src/server/growth/robotsPolicy.ts:22`). Rules older than 24 hours are read again first; if that fails, so does the branch (`src/server/growth/siteGrower.ts:734-738`). Growth by the user is not affected.
5. `explore` (`src/server/growth/siteGrower.ts:620`) discovers the example pages with a pause between them. Only growth by the user may use the configured AI provider (`src/server/growth/siteGrower.ts:405`).
6. `assess` (`src/server/growth/siteGrower.ts:636`) runs the main tool on each example. An outage, bot page or expired login makes the branch `failed`, no working example makes it `empty`, and content that another branch already has makes it `duplicate`.
7. `saveOutcome` (`src/server/growth/siteGrower.ts:686-726`) stores the proposal. It goes live at once only if an agent asked, `agentGrowth` is `auto`, the branch is switched on and the site has neither a saved session nor a login header (`src/server/growth/siteGrower.ts:713-715`).
8. `approve`, `setEnabled` and `remove` (`src/server/growth/siteGrower.ts:784-806`) belong to the user. Remove resets the branch and deletes everything below it, with all their tools; Home cannot be removed.
9. Each change clears the response cache, tells connected MCP clients that the tool list changed, and emits `site_updated` or `pending_growth` (`change`, `src/server/growth/siteGrower.ts:351-371`). A stdio process notices changes made by other processes within 15 seconds (`src/server/mcp/stdioRunner.ts:19`).

## If you change this

- **Hits:** `src/server/growth/siteGrower.ts`, `src/server/mcp/explorePage.ts`, `src/server/routes/apiRouter.ts:920-943`, `src/web/components/SiteMap.tsx`, `src/web/components/BranchDetails.tsx`, `tests/site-growth.test.ts`, `tests/site-tree.test.ts`
- **Does not hit:** `src/server/export/portableExporter.ts` (an exported server has no growth)

## Surfaces

| Surface | Role |
|---|---|
| Map tab (`SiteMap.tsx`, `BranchDetails.tsx`) | grow, approve, discard, remove, switch; **Agent growth** Propose / Auto / Off |
| MCP `explore_page` | lists and explores branches; cannot approve |
| `/api/sites/:slug/tree/*` | routes behind the Map tab |
| Watchdog (`src/server/watchdog/scheduler.ts:18`) | checks at most 10 grown tools per site and round, in turn |

## See

- Objects: [site-tree.md](../objects/blueprint/site-tree.md), [tool-spec.md](../objects/blueprint/tool-spec.md), [app-settings.md](../objects/runtime/app-settings.md)
- Source: `src/server/growth/siteGrower.ts`
