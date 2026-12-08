# @reactive-agents/docs-mcp

> MCP server that gives coding agents (Claude Code, Cursor, Codex, VS Code) the Reactive Agents docs, skills and examples for this exact version, offline.

[![npm](https://img.shields.io/npm/v/@reactive-agents/docs-mcp?color=CB3837&logo=npm)](https://www.npmjs.com/package/@reactive-agents/docs-mcp)
[![docs](https://img.shields.io/badge/docs-reactiveagents.dev-7C3AED)](https://docs.reactiveagents.dev/guides/agent-skills/)

> **Stability:** unstable. New package; tool names and output formats can change between minors. Pin the version that matches your `reactive-agents` install.

Coding agents know Reactive Agents only from training data, which lags the API. This server answers from the docs pages, consumer skills and runnable examples bundled into the package at build time. The content matches the package version, and the server makes no network calls.

## Install

Claude Code:

```bash
claude mcp add reactive-agents-docs -- npx -y @reactive-agents/docs-mcp@<version>
```

Cursor (`.cursor/mcp.json`), VS Code (`.vscode/mcp.json`, use `"servers"` instead of `"mcpServers"`) and other JSON-configured clients:

```json
{
  "mcpServers": {
    "reactive-agents-docs": { "command": "npx", "args": ["-y", "@reactive-agents/docs-mcp"] }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.reactive-agents-docs]
command = "npx"
args = ["-y", "@reactive-agents/docs-mcp"]
```

Replace `<version>` with your `reactive-agents` version: the content is bundled per release, so a matching version serves the docs for the API you installed. Drop the `@<version>` suffix to take the latest.

### No registry at start-up (project dependency)

`npx` asks the npm registry every time the server starts. To avoid that, install the package into the project and point your client at the installed bin:

```bash
bun add -d @reactive-agents/docs-mcp        # or: npm install -D @reactive-agents/docs-mcp
claude mcp add reactive-agents-docs -- ./node_modules/.bin/reactive-agents-docs-mcp
```

The content is bundled into the package and the server makes no network calls, so after the install it runs offline.

## Troubleshooting

### Claude Code shows `CONNECTION_CLOSED`

The server never started, and the client hides the reason. One common cause: your project or user `.npmrc` sets an npm release-age cooldown (`min-release-age`), and every release of this package is younger than the cooldown. npm then finds no installable version (`ENOVERSIONS` or `ETARGET`) and `npx` exits.

1. See npm's real error: from the project directory, run the exact command by hand, for example `npx -y @reactive-agents/docs-mcp@<version>`. The error prints in your terminal.
2. If it names the cooldown, register the server with the cooldown lifted for this one process, at user scope so it applies to every project:

   ```bash
   claude mcp add -s user reactive-agents-docs -e npm_config_min_release_age=0 -- npx -y @reactive-agents/docs-mcp@<version>
   ```

   The `-e` setting reaches only this server's `npx` call; your `.npmrc` is untouched.
3. Or skip the registry at start-up: install the package as a project dependency (section above). The install itself still goes through your package manager's cooldown rules, so a too-young release can be refused there too; the error is then visible in the install output rather than hidden by the MCP client.

## Usage

Your agent calls the tools itself. To embed the server in another process:

```ts
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createDocsServer, loadBundledContent } from "@reactive-agents/docs-mcp";

const loaded = await loadBundledContent();
if (loaded._tag === "Ok") await createDocsServer(loaded.bundle).connect(new StdioServerTransport());
```

## API

MCP tools (all read-only):

| Tool | Use it when |
|---|---|
| `search_docs(query, limit?, kind?, docType?)` | You need the right page, skill or example. Ranked keyword search with snippets, docs URLs and the id to fetch. Each docs page states its type and sidebar group. `docType` returns one type only. |
| `get_doc(path, section?)` | You want a docs page as markdown, or one section of it. `path` is a route (`guides/tools/mcp-tools`) or a docs URL. A `Kind:` line under the source link states the page's type and group. |
| `list_docs(group?, docType?)` | You want to browse. No argument: the docs groups, each with its overview page and page counts per type. `group`: that group's pages in reading order, with type and a one-line description. `docType`: every page of one type. |
| `list_skills()` / `get_skill(name)` | You want a task recipe (for example `tool-creation`, `mcp-tool-integration`). |
| `list_examples(query?)` / `get_example(path)` | You want runnable code. |
| `version()` | You check which framework version the content is pinned to. Also returns content counts and a link to the docs site (`docsUrl`). |

Docs pages and skills are also MCP resources: `reactive-agents-docs://docs/<path>` and `reactive-agents-docs://skills/<name>`. A missing page, skill, example or group returns an `isError` result with `structuredContent.error.code` `not_found` and the closest matches.

Exports: `createDocsServer(bundle)`, `loadBundledContent()`, `loadContentFile(path)`, `search(index, query)`, `buildSearchIndex(bundle)`, `intentOf(query)`, `asksForReleaseNotes(query)`, `attributedUrl(url)`, `DOC_TYPES`.

### Page types

Every docs page is one of four types (the [Diátaxis](https://diataxis.fr/) kinds), set by the page itself:

| `docType` | The page is | Ask for it when |
|---|---|---|
| `tutorial` | A lesson to follow start to finish | You are learning the framework |
| `how-to` | Steps to reach one goal | You are adding a feature: approval, an MCP server, streaming |
| `reference` | Exact signatures, options, flags and defaults | You are filling in a call |
| `explanation` | How and why a part works | You need to understand before you change something |

A page marked `mixed` does a second type's job too. `kind` (docs, skills, examples) and `docType` are different arguments: `kind` picks the content, `docType` picks the type of docs page, and setting `docType` leaves skills and examples out.

Ranking uses the type. The wording of the query picks an intent, and pages of the fitting type score 15% higher (7% for the next-best type and for `mixed` pages):

| The query has | Favors |
|---|---|
| "getting started", "first", "tutorial", "walkthrough" | `tutorial`, then `how-to` |
| "what is", "why", "how does ... work", "concept", "difference" | `explanation` |
| "how do I", "how to", "add", "set up", "connect", "configure" | `how-to`, then `tutorial` |
| An API name or flag (`withMCP`, `.withTools()`, `--provider`) | `reference` |

The first matching row wins, and plain topic words ("memory") get no boost. The boost reorders results whose text scores are close; it does not lift a weak match over a strong one. The structured result of `search_docs` reports the intent it used (`intent`).

Release notes (the What's New pages) are left out of search results unless the query names a version (`0.19`), or says release, changelog, what's new, breaking, upgrade or migrate. `docType: "release-notes"` returns only them. `get_doc` and `list_docs` always serve them.

## Privacy

The server makes no network requests. It reads the content bundled in the package and answers over stdio; it has no telemetry, no beacon and no update check.

Every `docs.reactiveagents.dev` URL the server itself returns (the `url` of a `search_docs` hit, the `Source:` line of `get_doc`, the `docsUrl` of `version`) ends with `?utm_source=docs-mcp`. The parameter only labels the link. If a person later opens that link in a browser, the docs site can count the visit as coming from this server. Nothing is sent unless someone opens the link, and the link carries no query text, no project data and no identifier. Links inside a page's markdown body are returned as written. `get_doc` accepts a URL with or without the parameter.

## Limitations

- Keyword search (BM25), not semantic search. API names and specific words work best. A misspelled word of five or more letters falls back to the closest indexed word.
- Results have a relevance floor: a query the content cannot answer returns few or no results instead of a padded list.
- The example index holds runnable entry files from `apps/examples/src` only. Tests, READMEs and the inner modules of multi-file demos are left out. Files that document a missing feature (expected to fail) and maintainer probes live in `apps/examples/internal`, which is not indexed.
- The intent boost reads the query's wording only. A bare API name whose guide matches far better than its reference entry still returns the guide first; pass `docType: "reference"` to get the reference page.
- Pages are converted to markdown by the docs site's own conversion (the one behind each page's `.md` twin): tabs, cards and asides become labelled text and no component tag is returned. Purely visual components (screenshots, demos) are dropped.
- Generated numbers in pages (package, strategy, provider, lifecycle phase and test counts) are filled in from data files tracked in the repository. Two counts the docs site takes from its working tree at build time (test files, and packages plus apps) are not in the bundle; a page that cites one shows `(count unavailable)` there.
- `get_doc` returns a page whole. A page over 20,000 characters starts with a note that lists its sections; pass `section` to read one.
- Content is fixed at build time. Install the version that matches your `reactive-agents` dependency.

## Publish to the MCP registry

Maintainer steps. The registry (registry.modelcontextprotocol.io) checks that the published npm package carries `mcpName` (`io.github.tylerjrbuell/reactive-agents-docs`, set in `package.json`) and that it equals `name` in `server.json`. Run these only after the release that includes `mcpName` is on npm:

1. Set `version` and `packages[0].version` in `server.json` to the released version (the release flow does not stamp this file).
2. Install the publisher: `brew install mcp-publisher`, or download the binary from the [registry releases](https://github.com/modelcontextprotocol/registry/releases/latest).
3. In `packages/docs-mcp`, run `mcp-publisher validate`.
4. `mcp-publisher login github` (device flow, authorize as `tylerjrbuell`).
5. `mcp-publisher publish`.

Repeat steps 1, 3 and 5 for each later release you want listed.

## Documentation

- [Agent skills for coding agents](https://docs.reactiveagents.dev/guides/agent-skills/)
- [MCP tools in your agents](https://docs.reactiveagents.dev/guides/tools/mcp-tools/)

## Runtime

Node.js 22.5+ (the bin runs under `npx`). Bun >= 1.1.0 also works.

## License

MIT. See [LICENSE](https://github.com/tylerjrbuell/reactive-agents-ts/blob/main/LICENSE).
