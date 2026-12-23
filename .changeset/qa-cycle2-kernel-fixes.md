---
"@reactive-agents/reasoning": patch
---

Three harness fixes from live QA cycle 2.

- A native-function-calling model's first iteration that ends cleanly with prose and no native calls no longer has fenced example calls in that prose read as tool calls and run. Taught-grammar protocol blocks, dialect markers, assignment-embedded reads and a reply that is only one printed call still extract.
- A permitted, cataloged tool the task names is now pinned visible under strict `discover` disclosure too, never beyond the permitted catalog.
- The observation preview no longer drops the opening lines of JSON-shaped text as "banner" lines when a later line holds a ` --flag`.
