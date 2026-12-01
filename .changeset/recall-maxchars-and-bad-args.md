---
"@reactive-agents/tools": patch
---

`recall(key, maxChars: N)` now returns the first N characters of the entry (the whole entry when it is shorter, `truncated: false`), not a 200-character preview. A recall call that reads an entry without a `key` (for example `{"_tool_result_6": "full: true"}`, or `full`/`maxChars` with no key) now returns an error that names `key` instead of silently listing the stored entries. More generally, a tool call whose every argument is an unknown parameter name now fails validation with the tool's valid signature, instead of running as a bare call. Tools with no parameters still ignore a stray argument.
