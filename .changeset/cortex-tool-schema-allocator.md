---
"@reactive-agents/cortex": minor
---

Cortex adopts the tool schema allocator. The tool disclosure picker (Lab Builder and the chat `/tools` picker) now offers Auto (default), All and Discover, and a saved `index` mode loads as Auto. A new Schema budget (tokens) field maps to `tools.schemaBudget` (whole number, 500 or more, empty = the framework default) and rides the exports. The LLM-call inspector shows each turn's allocation: spent against budget, an overrun flag, and every tool's presentation (full, compact, index) with its token cost. Channel acknowledgement calls (`ack`) render in the harness lane.
