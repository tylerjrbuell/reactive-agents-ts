# @reactive-agents/docs-mcp

> MCP server that gives coding agents (Claude Code, Cursor, Codex, VS Code) the Reactive Agents docs, skills and examples for this exact version, offline.

[![npm](https://img.shields.io/npm/v/@reactive-agents/docs-mcp?color=CB3837&logo=npm)](https://www.npmjs.com/package/@reactive-agents/docs-mcp)
[![docs](https://img.shields.io/badge/docs-reactiveagents.dev-7C3AED)](https://docs.reactiveagents.dev/guides/agent-skills/)

> **Stability:** unstable. New package; tool names and output formats can change between minors. Pin the version that matches your `reactive-agents` install.

Coding agents know Reactive Agents only from training data, which lags the API. This server answers from the docs pages, consumer skills and runnable examples bundled into the package at build time. The content matches the package version, and the server makes no network calls.

## Install

Claude Code:

```bash
claude mcp add reactive-agents-docs -- npx -y @reactive-agents/docs-mcp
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

Match your framework version with `npx -y @reactive-agents/docs-mcp@<version>`. As a project dependency: `bun add -d @reactive-agents/docs-mcp` (or: `npm install -D @reactive-agents/docs-mcp`), then run the `reactive-agents-docs-mcp` bin.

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
| `search_docs(query, limit?, kind?)` | You need the right page, skill or example. Ranked keyword search with snippets, docs URLs and the id to fetch. |
| `get_doc(path, section?)` | You want a docs page as markdown, or one section of it. `path` is a route (`guides/tools/mcp-tools`) or a docs URL. |
| `list_skills()` / `get_skill(name)` | You want a task recipe (for example `tool-creation`, `mcp-tool-integration`). |
| `list_examples(query?)` / `get_example(path)` | You want runnable code. |
| `version()` | You check which framework version the content is pinned to. |

Docs pages and skills are also MCP resources: `reactive-agents-docs://docs/<path>` and `reactive-agents-docs://skills/<name>`. A missing page, skill or example returns an `isError` result with `structuredContent.error.code` `not_found` and the closest matches.

Exports: `createDocsServer(bundle)`, `loadBundledContent()`, `loadContentFile(path)`, `search(index, query)`, `buildSearchIndex(bundle)`.

## Limitations

- Keyword search (BM25), not semantic search. API names and specific words work best. A misspelled word of five or more letters falls back to the closest indexed word.
- Results have a relevance floor: a query the content cannot answer returns few or no results instead of a padded list.
- The example index holds runnable entry files from `apps/examples/src` only. Tests, READMEs, the inner modules of multi-file demos, examples that document a missing feature (expected to fail) and maintainer probes are left out.
- `get_doc` returns a page whole. A page over 20,000 characters starts with a note that lists its sections; pass `section` to read one.
- Content is fixed at build time. Install the version that matches your `reactive-agents` dependency.

## Documentation

- [Agent skills for coding agents](https://docs.reactiveagents.dev/guides/agent-skills/)
- [MCP tools in your agents](https://docs.reactiveagents.dev/guides/tools/mcp-tools/)

## Runtime

Node.js 22.5+ (the bin runs under `npx`). Bun >= 1.1.0 also works.

## License

MIT. See [LICENSE](https://github.com/tylerjrbuell/reactive-agents-ts/blob/main/LICENSE).
