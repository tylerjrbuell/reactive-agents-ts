---
"@reactive-agents/cli": patch
---

`rax run --agent <file>` now honours the file's `outputSchema`. Before, the run dropped it without a word. With a schema, stdout carries the schema-valid value as JSON and `--events jsonl` puts `object` (or `objectError`) on `StreamCompleted`. An answer that does not fit the schema exits `1` and names the reason on stderr.
