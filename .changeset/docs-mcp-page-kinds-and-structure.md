---
"@reactive-agents/docs-mcp": minor
---

The docs MCP server now knows what kind of page each docs page is and where it sits in the docs sidebar.

- Every docs page in the index carries its Diátaxis kind (`tutorial`, `how-to`, `reference` or `explanation`), whether it is `mixed`, its sidebar group and its place in that group. The content build reads these from the docs site's own sources (page frontmatter and the sidebar), and fails when a page has no kind.
- `search_docs` states the kind and group of each docs hit (text and structured result: `docType`, `mixed`, `releaseNote`, `group`) and takes an optional `docType` argument that returns one kind only. `docType` is separate from the existing `kind` argument (docs, skills, examples), which is unchanged.
- Ranking prefers the kind that fits the question. "how do I", "how to", "add", "set up", "connect" favor a how-to guide; a bare API name or flag favors the reference page; "what is", "why", "how does ... work" favor an explanation; "getting started", "first", "tutorial", "walkthrough" favor a tutorial. The boost is 15% at most, so it reorders close results and does not lift a weak match over a strong one. The structured result reports the `intent` used.
- Release notes are left out of search results unless the query names a version, a release, the changelog, what's new, breaking changes or an upgrade, or `docType` is `release-notes`.
- `get_doc` adds a `Kind:` line under the `Source:` line with the page's kind and group.
- New tool `list_docs`: with no argument it lists the docs groups, each with its overview page and page counts per kind; with `group` it lists that group's pages in reading order with kind and a one-line description; with `docType` it lists every page of one kind.
- Page markdown now comes from the docs site's own markdown conversion. Tabs, cards and asides become labelled text, entry lists on reference pages lose their wrapper `<div>`, relative links become absolute, and generated numbers (`{metrics.*}`: package, strategy, provider, lifecycle phase and test counts) are filled in from data files tracked in the repository. The test-file count and the packages-plus-apps total have no tracked source and read `(count unavailable)`. Each entry of an entry list (for example `--agent <file>` or `withGuardrails(options?)`) is a section `get_doc` can return on its own.
- The server instructions describe the four kinds and when to use `list_docs` or `search_docs`.

The content bundle format is now 2 (`ContentBundle.groups`, new `DocPage` fields); the loader rejects a format 1 bundle. New exports: `DOC_TYPES`, `DocType`, `isDocType`, `intentOf`, `asksForReleaseNotes`, `DOC_TYPE_FILTERS`. Existing tools, arguments and result fields are unchanged. The server still makes no network requests.
