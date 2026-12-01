---
"@reactive-agents/tools": patch
---

`discover-tools` no longer loads the whole catalog. With no query, or a query that matches nothing, it still lists every available tool, but by name and one line, with no parameters. One call loads at most 8 tools (`maxDisclosed`), and fewer when an optional `schemaBudget` is set: the task-relevant tools first, or every tool when the catalog is that small. Before, `discover-tools {}` on an 80-tool catalog sent every schema from the next iteration on. A query that names tools exactly (`"notion-search notion-fetch"`) loads those tools. A query that names a harness meta tool such as `recall` that the run does not offer now gets a direct answer: the tool is not offered and cannot be called. It no longer gets the full catalog.

`recall` with `start`/`maxChars` (or another section argument) but no `key` now returns the entry list. A leading hint shows the call with `key`. Before, it returned an error. `content` without `key` is still an error. The tool description says up front that section reads need `key`.

When an argument name is unknown and close to a parameter name, the validation error now suggests it: `Did you mean "page_id" instead of "id"?`. A close name differs only in case or separators, is a substring, or is within edit distance 2. The check is deterministic.
