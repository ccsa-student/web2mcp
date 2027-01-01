# Benchmark expectation rules

The rules the drafts in `scripts/benchmark-expectations.json` were written and reviewed against. Approved on 2026-12-31.

## One expectation

```json
{
  "name": "Example Blog",
  "list": "blog posts",
  "observedItems": 10,
  "itemLinkPattern": "^https://example\\.com/blog/(?!category/)[a-z0-9-]+$",
  "requiredFields": [
    { "name": "title", "kind": "text" },
    { "name": "url", "kind": "url" },
    { "name": "date", "kind": "date" }
  ],
  "examples": [
    { "title": "Post number 1 about payments", "url": "https://example.com/blog/post-1", "fields": { "date": "March 1, 2026" } }
  ],
  "decoys": [{ "text": "Pricing", "url": "https://example.com/pricing" }],
  "stable": false,
  "fixedFacts": [],
  "notes": "how observedItems was counted, and anything a reader must know"
}
```

A stable list also has `"stableKind": "complete"`, `"record"` or `"all_time_ranking"`.
A page that cannot be used is written as `{ "name": "...", "blocked": "what the capture shows" }`.
Use it only when the capture is a bot check, a consent or login wall, an error page, or an empty shell.

### Rules for each part

- **list** — The main list of the page: the largest group of same-kind items in the main content area.
  Navigation, footer, sidebar, "related", "popular", "most read", promotion and filter lists are never the
  main list. Sections of one document (links that differ only after `#`) are not items.
  Write it as a plural noun phrase of 3 to 60 characters ("blog posts", "job openings", "top-level domains").
- **needsBrowser** — `true` when the main list is missing from the page's first HTML, or only partly in it, and
  a browser is needed to see all of it. The benchmark then has the app open the page in its browser from the
  start. When `false`, the app decides for itself whether to open its browser.
- **observedItems** — How many items the main list shows in the capture. Count the main list itself, from
  the visible text or the links, and say in `notes` how. Do not count the same kind of thing shown in
  other blocks of the page.
- **itemLinkPattern** — A regular expression, anchored with `^` and `$`, tested against the full address of
  every link on the page (the part after `#` is ignored). It describes the **shape** of an item address:
  host, path structure, and character classes for the changing parts.
  - It must take the link of every item of the list.
  - It must reject every link that is another kind of thing: category, tag, topic, author, pagination,
    navigation, feed and promotion pages.
  - It may also take links to the same kind of thing shown elsewhere on the page (a "most read" box,
    another tab, a featured card).
  - It must never include or exclude a link by naming one item: no slug, id, number or title of a single
    item. Naming a section, category, topic or page type is allowed (`(?!category/|tag/)`, or a short list
    of section names). The test: would the pattern still be right after every item on the page has been
    replaced by a new one?
  - Use `null` when the items have no link of their own, when they link to other websites that share no
    shape, or when no shape separates the items from other kinds of links without naming items.
- **requiredFields** — 1 to 6 fields, `title` first. `url` (kind `url`) must be listed whenever the items
  have their own link, with or without a pattern.
  Kinds: `text`, `url`, `date` (a date, a year, a weekday, "tomorrow" or "3 hours ago"), `price` (a currency sign or code with a number),
  `number` (contains a digit). Names are lower snake case, the plain common word (`date`, `author`, `price`,
  `company`, `location`, `status`, `category`, `comments`, `rating`); for a table use the column headings.
  List a field only if the list page itself shows it for at least 9 of 10 items. Never list a field that is
  only visible on the item's own page. The category's core fields must be listed whenever the page shows them
  for at least 9 of 10 items:

  | Category | Core fields besides title and url |
  |---|---|
  | Company blogs; Company newsfeeds and pressrooms; Public newsfeeds; Docs and changelogs | date |
  | E-commerce | price |
  | Jobs | location; else team or department as `category` |
  | Events | date |
  | Academic | authors as `author` |
  | Forums and issue trackers | one of author, replies or comments (number), status |
  | Marketplaces | price; else rating or installs (number) |
  | Tables and registries | the first columns of the table, up to 5 |
  | Profiles and directories; Travel; Other websites and web apps | whatever every item shows besides its name, if anything |

- **examples** — Exactly 3 items of the main list from `captureA`, from different places in the list (not the
  first three). `title` is the item's name exactly as the visible text shows it. `url` is its link. `fields`
  holds, for every required field other than title and url, the value exactly as the visible text shows it
  next to that title.
- **decoys** — 3 to 5 links on the same page that are another kind of thing than the list's items and that a
  careless tool could return instead: navigation, footer, category, pagination, promotion. `text` is the
  link text as shown; `url` its address. With a pattern, at least 3 decoys need a url, and the pattern must
  reject every one of them. Prefer decoys whose address looks most like an item address.
- **stable** and **stableKind** — `stable` is `true` only when the list is one of these three kinds:

  | stableKind | The list is | Fixed facts must come from |
  |---|---|---|
  | `complete` | shown whole on this page (no next page, "load more" or "show more" for it), and entries are not removed when new ones are added: a registry, an index, a table of record, the proceedings of a past event, a full changelog or archive | anywhere in the list |
  | `record` | a record ordered newest first of which the page shows the newest part; an entry never changes once added; and at most one third of the shown entries are dated in 2026 | the first two thirds of the list |
  | `all_time_ranking` | ranked by a total that only grows: all-time downloads, total votes, a score summed over all votes | the first third of the list |

  Everything else is `false`: the newest posts, jobs, events or listings; search results; rankings by current
  sales, trend or recent activity; product ranges; lists of staff or members of which the page shows a part.
- **fixedFacts** — Only when stable: 2 or 3 entries of the main list that will still be on this page in a year,
  taken from the part of the list the table names. `title` as shown, `url` its item link whenever `url` is a
  required field. Never a title that contains a changing value (a count, a price, a rank, a version in
  progress). When not stable: `[]`.

## Mechanical checks (validate.mjs)

| Code | Fails when |
|---|---|
| V1 | the capture is unusable but the entry is not marked blocked, or the entry is marked blocked although the page loaded |
| V2 | the entry breaks the format above (including: stable without a stableKind, a stableKind on a list that is not stable) |
| V3 | the pattern is not anchored, does not compile, or takes fewer than 80% or more than 300% of observedItems |
| V4 | fewer than 3 or more than 5 decoys; a decoy is not on the page; the pattern accepts a decoy |
| V5 | not exactly 3 examples; a title is not on the page; a link is not an item link; a field value is missing, of the wrong kind, or not shown within 800 characters of its title |
| V6 | a stable list without 2 or 3 fixed facts; facts on a list that is not stable; a fact that is not on the page, lacks its link, or is not an item link |
| V7 | the pattern contains a number of 5 or more digits, or is longer than 600 characters |

On `captureB` the checks V1, V3, V4, V6 and V7 run again; examples are not checked there because lists change.

## Review checks (the reviewer's own judgement, each with a fixed failure rule)

| Code | Disapprove when |
|---|---|
| V* | `validate.mjs` reports any failure for the entry on `captureA` or `captureB` |
| J1 | the chosen list is navigation, footer, sidebar, related, most read, promotion or filters; or another group of same-kind items in the main content area has more items than the chosen one. Sections of one document are not items and never count as a group |
| J2 | an item of the main list has a link the pattern does not take; or a link the pattern takes is another kind of thing than the list's items (category, tag, topic, author, pagination, navigation, feed, promotion). The same kind of thing shown elsewhere on the page is allowed. Check every taken link when there are 40 or fewer, otherwise the first 40 and the last 10 |
| J3 | observedItems differs by more than 20% from the reviewer's own count of the main list's items |
| J4 | a required field is shown for fewer than 9 of 10 items. Pick 5 items (the 1st, 2nd, middle, second-last and last of the list); when one of them lacks the field, count over the whole list (the first 40 items when there are more) and apply 9 of 10 to that count |
| J5 | a core field of the category is shown for all 5 picked items but is not a required field; or the items have their own link but url is not a required field |
| J6 | stable or stableKind is wrong by the table: stable is true but the list fits none of the three kinds; the stableKind named is not the one the list fits; or stable is false although the list fits one of the kinds |
| J7 | a fixed fact comes from outside the part of the list its kind allows, or its title contains a changing value |
| J8 | the entry is marked blocked although `captureA` or `captureB` shows the real page; or it is not marked blocked although both captures show a bot check, a wall, an error or an empty shell |
| J9 | a decoy is in fact an item of the list, or the same kind of thing as the items |
| J10 | the pattern includes or excludes a link by naming one item (its slug, id, number or title). Naming a section, category, topic or page type is allowed. Also fires when the pattern is null although a shape that names no item would take every item and reject every other kind of link |

An entry is approved only when none of these rules fires. "Probably fine" is not a reason to approve, and
"could be better" is not a reason to disapprove: name the code and the evidence, or approve.

## Grading a run (`scripts/benchmark-grade.ts`)

`minItems` is 80% of `observedItems`, rounded up, on every site.

For each site the benchmark discovers the page with the app as the Studio does, including the comparison with a browser, calls every list tool the app offers for it with no parameters (the collection tools and any promoted API tool; when there is none, the first tool), and loads the page in a browser at that moment. Tools that read the same address in a browser share one load of it, made after discovery, so a site with four lists is not loaded four times. Each tool's answer is graded on its own and the site gets the highest level any one of them reaches. When two tools tie, the one offered first counts. A site reaches a level only when it has reached every level before it.

The report names the tool that was graded and says so when it was not the first one. Its summary counts how many sites reached "Right list" from the first list tool and how many from a later one, so a pass that needs the reader to pick the right list is not hidden. A site that gives no answer within 120 seconds gets level 0.

| Level | Reached unless |
|---|---|
| 1 Reachable | discovery or the call fails, or the tool returns no items |
| 2 Right list | more than 1 in 10 returned items is wrong; or the distinct right items number fewer than `minItems`. With a link pattern, an item is wrong when its link does not fit the pattern. Without one, an item is wrong when its title or link is one of the decoys |
| 3 Right fields | a required field is not held, with a value of its kind, for 9 of 10 right items. Title and link aside, each required field needs a returned field of its own, a field that only repeats the title never counts, and an address never counts as text, a date, a price or a number |
| 4 True values | a returned title is not in the text the browser shows, or a returned link is not among the page's links (a picture's address is not a link and is left out of the grading); or a fixed fact that is on the live page was not returned; or the live page could not be loaded |

The browser reads the page at the top and again after each screenful it scrolls down, up to 12 screens, and whatever it showed at any of those stops counts as shown: a long list that only draws the rows in view is not cut short. Titles are compared without regard to case, spacing and whether a quote mark is straight or curly, links without the part after `#` and a trailing slash. The title is the returned field named `title` or `name`, else the first returned field that holds text.

A fixed fact that is no longer on the live page is reported as "expectation out of date" and does not count against the app.
