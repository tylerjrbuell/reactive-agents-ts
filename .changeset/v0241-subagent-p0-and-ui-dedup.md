---
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

Fix subagent false rejections, completion-gap refusals, parent failure delivery, MCP tool-surface selection, and Cortex UI duplicate worker rendering:

- **Spill grounding & inline curation**: Stop rejecting complete answers as `uninspected-spilled-observation` when full observations were shipped inline by the curator, when the spill key or disk path was inspected via `recall`/`file-read`/`shell-execute`, when an earlier duplicate spill from the same tool and target was superseded by a newer inspected spill, or when `recall` is unavailable on the run's tool surface.
- **Completion-gap exit gate**: Stop demanding `web-search` on `"look up"` / `"search"` phrasing when `web-search` is not callable on the run's tool surface or when a specialized/MCP search, lookup, query, list, get, or fetch tool already succeeded.
- **Subagent failure & steer delivery**: Reconcile live vs settled background subagents on user steering pauses and auto-join so finished or failed children are never listed under `Still running` and every settled child is delivered in `Background sub-agents finished` with truthful `failed` status and concise error details in `manage-agents` and auto-join observations.
- **Attached MCP tool-surface selection**: Rank attached MCP tools deterministically by task relevance and discovery-entry tools (`list_*`, `search*`, task-keyword matches), admit a balanced slice across attached servers on Turn 0, and keep the selected slice stable across turns.
- **Cortex UI worker deduplication**: Update continued subagent workers in place by canonical logical worker identity across server state and UI stores, eliminate duplicate top and bottom worker pill rows inside a single chat turn, and keep the header running-agent counter aligned with active workers.
