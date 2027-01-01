# Objects — Noun Clusters

Object cards describe the durable types, stores, and runtime surfaces of `web2mcp`. Open one cluster index, then only the card you need.

## Clusters

| Cluster | Scope | Index |
|---|---|---|
| `blueprint` | Site blueprints, page tree, tool specs, field recipes, captured and suggested APIs | [blueprint/_index.md](blueprint/_index.md) |
| `healing` | Heal events, execution results, immutable blueprint revisions | [healing/_index.md](healing/_index.md) |
| `runtime` | Requests that wait for a yes, app settings, atomic JSON store, sessions, security, hidden headers, proxies, exporter, Drift Lab | [runtime/_index.md](runtime/_index.md) |

## Check

Rebuild cluster indexes after any card addition or frontmatter edit:

```powershell
python -I map/_tools/index.py map/objects/blueprint map/objects/healing map/objects/runtime
```
