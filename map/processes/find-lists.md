---
type: process
universe: live
status: verified
verified: 2027-01-02
branch: main
description: Turn the markup of one page into list tools - find repeating items, name their parts, pick title and link, and add what the page shows beside them
consumes: [../objects/healing/selector-rules.md]
produces: [../objects/blueprint/tool-spec.md, ../objects/blueprint/field-recipe.md]
---

# find-lists

Reads one page and offers a list tool for each list worth reading, without a model and without a request (`analyzeDomForTools`, `src/server/discovery/domAnalyzer.ts:492`).

## Input → Movement → Output

Input: the parsed page, its address and its structured data, from [discover-site.md](discover-site.md).
Movement: find groups of alike elements, read their parts, keep the lists that read well, and rank them.
Output: up to four list tools, up to three made from links, and the search and detail tools of the best list.

## Why this shape

A page holds many repeating groups, such as menus, tiles and the parts of a tile, and the markup does not say which one a person means. Ranking groups by what reading them really returns (`probe`) keeps a menu from winning by its length alone.

## Steps

1. **Find groups** (`detectRepeatingCollections`, `src/server/discovery/domCollectionDetector.ts:668`): table rows, definition lists, drawings, siblings of one kind, all articles of a page when no stronger group holds them, elements the page defines itself, link tiles and linked headings. Groups gain from item links of one shape, which differ from item to item (`rankByItemLinks`, `src/server/discovery/domCollectionDetector.ts:259`). Groups with links of the same shape are also offered joined. Rows that the page wraps whole in a link count as rows of their list (`addLinkWrapped`, `src/server/discovery/domCollectionDetector.ts:245`).
2. **Read the parts** of the best six groups (`extractListFields`, `src/server/discovery/domFieldExtractor.ts:426`; `extractTableFields` for tables, which reads the table as a grid, so merged and heading cells do not shift the columns: `itemRows`, `dataCells`, `src/server/healing/tableGrid.ts`): parts of five sampled items, and of up to three elements that follow every item, become at most twelve fields. A part is named by what the page calls it (class, id and `data-` names), not by the words of its tooltip or script bindings. A part the markup does not name is named by what the page shows: a label, a `data-testid`, the words or unit beside it (`namesFromPage`, `src/server/discovery/fieldNames.ts`; singular and plural in `wordForms.ts`). Of a price and its crossed-out or repeated forms, the price to pay is `price` and the former one `old_price` (`src/server/discovery/salePrices.ts`).
3. **Leave out** parts that repeat another part, and parts that say the same for every item. The latter stay if the link of the item names them as its description (`aria-describedby`), if the page calls them a category or a tag, or if they are a status word such as "Free" or "In stock".
4. **Pick title and link.** A list without a clear title takes the part that is linked or named as one and differs from item to item. The link is that of the title, or else the one that differs most; links to categories and tags come last.
5. **Rank** by reading each list for real (`probe`): it must pass validation, and half its items need a title if it has one.
6. **Offer** the best list, and up to three others (`list_<entity>_2` and so on) of five or more items that are not parts of a listed item.
7. **Offer links as lists** when they hold more than the listed ones:
   - `list_linked_entries` (`src/server/discovery/domAnalyzer.ts:448`): links of one class inside the items of the best list, at least two per item on average, nearly all to pages of their own, and all on this site.
   - `list_headlines` (`src/server/discovery/domAnalyzer.ts:425`): five or more linked headings that outnumber every listed list, none of which holds 80% of them.
   - `list_headlines_on_site`: only those that stay on the site, when five or more stay and five or more leave.
   - If each link has an `article` or `li` of its own, that box becomes the item, so that its category or summary is returned too (`inItsBox`, `src/server/discovery/domAnalyzer.ts:416`).
8. **Add what stands beside the items** (`withNearbyFields`, `src/server/discovery/nearbyFields.ts:24`): up to three values, namely the heading above a group, a date around it and a text after it. Nine of ten items must have the value, and it must not be the same for all. The heading is called `section`, unless items with nothing but a title, link and picture already took it as their `category`. When no field is a date, a date that nine of ten items name in a short line becomes a field of its own.

## If you change this

- **Hits:** `src/server/discovery/domAnalyzer.ts`, `src/server/discovery/domCollectionDetector.ts`, `src/server/discovery/domFieldExtractor.ts`, `src/server/discovery/domTextUtils.ts`, `src/server/discovery/nearbyFields.ts`, `src/server/discovery/fieldNames.ts`, `src/server/discovery/wordForms.ts`, `src/server/discovery/salePrices.ts`, `src/server/discovery/textScripts.ts`, `src/server/healing/tableGrid.ts`, `tests/field-names.test.ts`, `tests/sale-prices.test.ts`, `tests/table-grid.test.ts`, `tests/table-columns.test.ts`, `tests/text-scripts.test.ts`, `tests/list-discovery.test.ts`, `tests/list-fields.test.ts`, `tests/discovery-quality.test.ts`, `tests/hybrid-and-discovery.test.ts`, and the [benchmark](../../benchmark/CONTEXT.md), which grades every list tool of 70 pages
- **Does not hit:** sites that are already saved. Their tools keep their selectors until the site is refreshed or healed.

## Surfaces

| Surface | Role |
|---|---|
| `discoverSite.ts` | calls it for the plain page, the browser's page and captured page fragments |
| `llmDiscovery.ts` | may replace a weak list with a proposal of the configured model ([discover-site.md](discover-site.md)) |

## See

- Objects: [tool-spec.md](../objects/blueprint/tool-spec.md), [field-recipe.md](../objects/blueprint/field-recipe.md), [selector-rules.md](../objects/healing/selector-rules.md)
- Source: `src/server/discovery/domAnalyzer.ts`
