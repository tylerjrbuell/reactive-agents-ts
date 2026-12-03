---
"@reactive-agents/docs-mcp": patch
---

`get_doc` lists the sections of a long page whose body opens with its own `#` title.

A page over 20,000 characters comes back with a note that names its sections, so the next call can pass `section`. The note used the shallowest heading depth and was left out when that depth had one heading, which is the case for a page that carries a lone `#` title above its `##` sections. It now lists the shallowest depth that has at least two headings.
