# System Map Schema

Closed node types and verification rules for `map/`.

## Closed Node Types

Only two card types are permitted:

- `object` — A durable noun (type, store, router, middleware bundle) under `map/objects/<cluster>/`. Template: `map/_templates/object.md`.
- `process` — A repeating movement (verb) under `map/processes/`. Template: `map/_templates/process.md`.

## Required Frontmatter

### `object` card

```yaml
---
type: object
cluster: blueprint | healing | runtime
universe: live | leftover | ghost
status: stub | verified | stale
verified: 2026-12-28
branch: main
entity: src/path/to/file.ts
description: One-line summary used by _tools/index.py
---
```

### `process` card

```yaml
---
type: process
universe: live | leftover | ghost
status: stub | verified | stale
verified: 2026-12-28
branch: main
description: One-line summary used by _tools/index.py
consumes: [../objects/<cluster>/<card>.md]
produces: [../objects/<cluster>/<card>.md]
---
```

## Required Sections

- **Object card**: One-sentence intro (naming product + code term if different), `## Why this shape`, `## Shape` (with `path:line` citations), `## Connected to` (`owns`, `owned-by`, `joins`, `looks-like-but-is-not`), `## If you change this` (`Hits` / `Does not hit`, first-order only), `## Surfaces`, `## See`.
- **Process card**: One-sentence intro, `## Input → Movement → Output`, `## Why this shape`, `## Steps` (numbered with `path:line` citations), `## If you change this` (`Hits` / `Does not hit`), `## Surfaces`, `## See`.

## Verification Rule

- `status: verified` is allowed **only** when `verified: 2026-12-28`, `branch: main`, and every cited `path:line` has been checked against current source on `main`.
- If source changes without re-checking a card, downgrade `status:` to `stale` rather than leaving an unverified date.
