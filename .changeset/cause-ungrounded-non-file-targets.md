---
"@reactive-agents/trace": patch
---

`rax-diagnose cause` (and `analyzeCause`) now reports `ungrounded-success` for a successful run that was asked to make something outside a file, such as a page, issue or message, when no tool made it. The run's mutating tools come from its recorded tool surface: every tool core's `isActionTool` accepts counts. The trace records no per-tool `mutatesExternalState`, so an unclassified tool counts as mutating, which matches how the kernel reads an unclassified schema. Before this change, only requests that named a file path counted. A run that wrote its "create a report in a new Notion page" answer in chat therefore read `cause=none`. Traces without a `tool-surface-resolved` event keep the file-only rule. The verdict's `missing` list says when the tool effects were inferred.
