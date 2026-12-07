---
"@reactive-agents/tools": minor
---

`file-read` returns numbered lines by default (`cat -n` style: line number, tab, text), so a model that cites a line cites the right one. New optional parameters: `offset` (first line, from 1) and `limit` (line count) read one range of a large file and report `startLine`, `endLine`, `totalLines`, `continues` and `nextOffset`; `lineNumbers: false` returns the raw text as before. `start_line`/`end_line` are healed to `offset`/`limit`. The numbers are display only: `file-edit` still matches on text. A call without `offset`, `limit` or `lineNumbers: false` now gets numbered text, not raw text.

`createSpawnAgentTool(allowedModels?)` and `createSpawnAgentsTool(allowedModels?)` expose an enumerated `model` parameter only when the developer passes a non-empty list; without it the schemas are unchanged. New exports `resolveSpawnModel` (refuses a model outside the list, naming the model and the list) and `reportRequestedTools` (names requested spawn `tools` the sub-agent cannot have, instead of dropping them silently) for the runtime's spawn handler.
