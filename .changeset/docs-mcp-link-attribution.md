---
"@reactive-agents/docs-mcp": patch
---

Every docs-site URL the docs MCP server returns now ends with `?utm_source=docs-mcp`, so a visit a person makes by opening one can be counted on the docs site. This applies to the `url` of each `search_docs` hit (text and structured result), the `Source:` line of `get_doc` and of the docs resources, and the `version` tool. The parameter sits before any `#anchor` and is never added twice. The server still makes no network requests and sends nothing itself: the parameter only labels a link. Links inside a page's markdown body are returned as written, and `get_doc` accepts a URL with or without the parameter. New export: `attributedUrl(url)`.

One result-shape change: the `version` tool's structured result has `docsUrl` (a link to open, with the parameter) in place of `docsBaseUrl`, and its text ends with that link.

The example index no longer sees expected-failure files or maintainer probes at all: they moved from `apps/examples/src` to `apps/examples/internal`, which is not indexed. Two demos gained header comments and are now indexed (`demos/halopedia-agent.ts`, `demos/island-sim/index.ts`); two maintainer scripts that were indexed by mistake are gone (`advanced/with-lean-harness.ts`, `research/perf-bottleneck-isolation.ts`). The index still holds 57 examples; 54 files under `apps/examples/src` are left out (22 tests, 22 demo modules, 10 READMEs). Several example titles and summaries were rewritten in plain words.
