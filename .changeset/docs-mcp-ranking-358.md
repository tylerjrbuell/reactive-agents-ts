---
"@reactive-agents/docs-mcp": patch
---

`search_docs` ranks explanation pages more firmly for questions that open with "what is", "what are" or "why" (#358).

A how-to page with one matching heading could pass the explanation page for "what is the harness" (a margin of about 8%). These questions now get a 30% boost for explanation pages, up from 15%, so the margin is about 22%. Other intents keep their 15% boost.
