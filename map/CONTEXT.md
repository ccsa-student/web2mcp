# System Map — Contract & Walk Guide

This folder is the ICM System Map for `unlatch`. It indexes nouns (`objects/`), verbs (`processes/`), and change impacts (`effects/`).

## How to Walk

1. Start at [../AGENTS.md](../AGENTS.md) or [AGENTS.md](AGENTS.md).
2. For a planned edit, open [effects/CONTEXT.md](effects/CONTEXT.md) first, then only the 1–3 cards it names.
3. For a concept or type, open the cluster `_index.md` under [objects/CONTEXT.md](objects/CONTEXT.md), then the card.
4. For an end-to-end flow, open [processes/_index.md](processes/_index.md), then the verb card.
5. Follow `See` citations directly to `src/` — do not read all cards in a folder.

## Universes

| Universe | Meaning |
|---|---|
| `live` | In force on `main`. Cite and implement against these. |
| `leftover` | Still present, not the main path. Touch only when explicitly in scope. |
| `ghost` | Named or aspirational, not wired. Never implement against these. |

## Naming & Conventions

- All card filenames use **kebab-case** (`site-blueprint.md`, `execute-and-heal.md`).
- Node types are closed (`object`, `process`); see [_meta/schema.md](_meta/schema.md).
- Copy templates from `_templates/object.md` or `_templates/process.md` when adding a new card.
- Never hand-edit any `_index.md`.

## Verification Commands

Run from the repository root:

```powershell
python -I map/_tools/index.py map/objects/blueprint map/objects/healing map/objects/runtime map/processes
python -I map/_tools/links.py
python -I map/_tools/links.py .
```

## Check

`python -I map/_tools/links.py .` exits `0` with `0 broken`, and every `status: verified` card carries a `verified:` date, `branch:`, and real `path:line` citations.
