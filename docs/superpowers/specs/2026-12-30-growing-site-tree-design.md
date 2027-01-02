# Growing Site Tree — Design

## Intent

Today a site's tools come from one page plus one linked item. A question that needs another page means running discovery again by hand and connecting another server. This lets one site's MCP server gain tools page by page, grown by the user in Studio or by an agent mid-task.

**Goals:** one MCP server per site; growth by user and agents; growth always ends, whatever the site's links look like; nothing an agent finds goes live unreviewed unless the user allows it.

**Non-goals:** crawling a whole site in one go, following links to other sites, growing exported standalone servers. (Reading `robots.txt` was one at first; unlatch reads it by now.)

**It has failed if** it fetches pages in a loop, triggers an action on the site, buries an agent in near-identical tools, or lets one bad request damage a working tool.

## Approaches

| Approach | Trade-off |
|---|---|
| **One site with many pages inside (chosen)** | One server to connect; tools must record which page they came from |
| Each page becomes its own linked site | Least new code; dozens of servers to connect |
| Crawl everything up front | Hands-off; floods the site with requests and the agent with tools |

Decided by the user: the first approach, growth by both the user and agents, and protection against pages linking back to their parent. Everything else below is a proposal made from the code and the prototype.

## What the prototype showed

The rules below were run until nothing was left to explore, or 20 pages, on three public sites (browser rendering off):

| Site | Pages fetched | Branches | Links back to known pages, ignored | Ended by |
|---|---|---|---|---|
| Books to Scrape | 4 | 4 | 67 | nothing left |
| Quotes to Scrape | 3 | 3 | 17 | nothing left |
| Hacker News | 20 | 35 | 1,985 | page limit |

It also corrected two ideas:

- **Same tool shape does not mean same page.** Hacker News `/newest` and `/ask` have the same shape as the home page but different stories. Duplicates are therefore judged by content, not by tool shape.
- **Empty results must not count as equal.** The prototype wrongly called four unrelated pages duplicates because it extracted nothing from each.

## How it works

A site holds a tree of **branches**. A branch is one URL pattern, such as `/tag/{slug}`, with example addresses. The home page is the root.

1. Discovery records the page's same-site links and groups them into unexplored branches.
2. Growing a branch discovers up to two of its example pages, picks the better result, and checks that tool on both.
3. A pattern becomes one tool with a parameter: `list_books(slug)`, with examples in the description. A single page gets a tool named after it: `list_newest`.
4. New links from those pages become child branches, which can be grown once their parent is live.
5. If the tool works on only one of the two examples, the branch **splits** into up to 10 single-page branches.

### Loop protection

1. **One address per page.** Fragments, tracking parameters, parameter order, trailing slashes, `index.html` and page numbers are removed before comparing.
2. **One place per pattern.** A link that matches any known branch (itself, its parent, a sibling or any other) is ignored. Each branch keeps the one parent that found it first, so the result is always a tree even when the links are not.
3. **Redirects are followed, then checked.** A page that lands on another branch's address is marked a duplicate.
4. **Content check.** A list sharing at least 80% of its items with an explored list is a duplicate. Duplicates get no tools and no children. Empty results never match.
5. **Endless addresses collapse.** Numbers and IDs are placeholders, so calendar pages fall into one branch.
6. **One branch per request.** Growing never triggers more growing, and asking for an explored branch returns the saved result without a request.
7. **Hard limits per site:** 3 links deep, 60 branches, 25 explored branches.

### Safety

- Links that act (vote, logout, login, delete, cart, checkout and similar) are listed as skipped and never opened.
- At least 500 ms between example pages, and one growth at a time per site.
- An unknown parameter value, such as a mistyped category, must not mark the site degraded or save a changed recipe.
- Patterned branches use page-based tools only. Repairing a JSON tool replaces its address with a fixed one, which would drop the parameter.

### Agents

A per-site setting, **Agent growth**:

- **Propose (default):** the agent gets the tool preview and sample items immediately, and the branch waits for approval.
- **Auto:** the tools go live at once. A site with a saved login is always treated as Propose.
- **Off:** agents cannot grow.

Agents get one extra tool, `explore_page`. With no input it lists branches; with a pattern or address it grows that branch. Limits: 10 branches an hour per site, and no AI-assisted discovery, so an agent cannot spend the user's LLM credit.

Locally run servers, such as those in Claude Desktop, check for new live tools every 15 seconds and send the standard "tool list changed" message. A client that ignores that message still needs a restart; which clients act on it has not been tested. Clients connected over HTTP see new tools when they next list tools.

### Health checks

Home-page tools are checked every scheduled round, plus up to 10 grown tools in rotation. Unchecked tools keep their last result, so status does not flicker. A manual check covers everything. If a tool's example page has gone (404 or 410), the check moves to the next example.

## Studio

A **Map** tab between Playground and Blueprint:

```
shop.example                  Agent growth [Propose v]
Explored 3 of 25
├─ ● Home                      list_items +2     [on]
│  ├─ ● books/{slug}  (50)     list_books        [on]
│  ├─ ◐ catalogue/{slug} (20)  1 tool to review  [Review]
│  └─ ◌ all-books              same as Home
└─ ⊘ Skipped (2)               login
```

- **Selecting a branch** shows its example addresses, tools and sample items.
- **Actions:** Grow, Approve, Discard, on/off, and Remove (also removes everything below it). Remove is the undo, and rollback still works.
- **Existing sites** show "Map this site", which reads the home page's links once.
- **Playground** groups tools by branch. The command palette can open the Map.
- **A notice** appears when an agent proposes a branch.
- **Above 30 live tools**, the Map suggests Code Mode.

Switching a branch off hides its tools from agents, REST v1, OpenAPI and exports. They stay usable in the Playground.

## Known limits

- Not tried on JavaScript-heavy or logged-in sites.
- Growth by a Claude Desktop process appears in an open Studio only after a refresh, because the two processes share files, not events.

## Left to the builder

Component layout inside the Map tab, wording of messages, and internal helpers.
