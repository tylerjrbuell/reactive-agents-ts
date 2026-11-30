---
"@reactive-agents/reasoning": patch
---

Fix: terminal synthesis with no detected output format no longer lets the model echo raw tool JSON. The synthesis prompt now says to answer in clear natural language unless the request names a format (table, markdown, JSON, CSV, code, list). Requests that name a format keep their format directive.
