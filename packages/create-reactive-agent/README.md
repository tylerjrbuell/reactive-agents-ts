# create-reactive-agent

> Scaffold a new Reactive Agents TypeScript project with one command: pick a template, a provider and a package manager.

[![npm](https://img.shields.io/npm/v/create-reactive-agent?color=CB3837&logo=npm)](https://www.npmjs.com/package/create-reactive-agent)
[![docs](https://img.shields.io/badge/docs-reactiveagents.dev-7C3AED)](https://docs.reactiveagents.dev/features/create-reactive-agent/)

> **Stability:** unstable. Templates, the generated files and the CLI flags can change between minor versions with a changelog note; the programmatic API has no stable-tier commitment.

## Install

Nothing to install. One command creates a project:

```bash
npm create reactive-agent my-agent
# or: bun create reactive-agent my-agent
# or: pnpm create reactive-agent my-agent
```

To call the scaffolder from your own code, see [Programmatic use](#programmatic-use).

## Usage

Run the command without flags for interactive prompts, or pass flags for a non-interactive run:

```bash
npm create reactive-agent my-agent -- \
  --template=streaming \
  --provider=anthropic \
  --pm=bun \
  --yes
```

### Project name

The name becomes both the directory and the `name` in the generated `package.json`, so it follows npm's rule for an unscoped package name:

- lowercase letters, digits, `-`, `_` and `.` only (no spaces, no path separators)
- starts with a letter or digit
- at most 214 characters
- not `node_modules`

Valid: `my-agent`. Invalid: `My Agent` (uppercase and a space). `.` (scaffold into the current directory) is not supported. An invalid name is an error before anything is written.

### Set your API key

Cloud providers need a key. Copy the generated stub, then set the real value:

```bash
cd my-agent
cp .env.example .env   # then set the provider key (for example ANTHROPIC_API_KEY) in .env
```

The stub holds a `your-key-here` placeholder. The generated project treats that placeholder as a missing key: it prints the fix and exits 1 instead of sending it to the provider. The message also names the keyless options: `npx rax demo`, or scaffold again with `--provider=ollama`. Ollama needs no key; its default model (`qwen3:4b`) is a ~2.5 GB download the first time.

### Coding agents

Every project includes two files for coding agents (Claude Code, Cursor, Codex):

- `AGENTS.md` tells the agent to trust the current docs over its training data, lists the project's scripts and the builder rules, and names the docs MCP server.
- `.mcp.json` registers the `reactive-agents-docs` MCP server, which runs [`@reactive-agents/docs-mcp`](https://www.npmjs.com/package/@reactive-agents/docs-mcp) with `npx -y @reactive-agents/docs-mcp@<range>`. The range is the project's `reactive-agents` range, so the docs, skills and examples it serves match the installed framework. The content is bundled in the package, so the server makes no network calls (`npx` downloads the package once).

Claude Code reads `.mcp.json` from the project root. Setup for other clients: [Use the docs MCP server](https://docs.reactiveagents.dev/guides/agent-skills/#use-the-docs-mcp-server).

### Templates

| Name | Description |
| --- | --- |
| `minimal` | Single-file agent, no tools. Best starting point. |
| `with-tools` | Agent with built-in tools (web search, HTTP, file I/O, and code execution; shell is separately gated). |
| `streaming` | Token-by-token streaming via `agent.runStream()`. |
| `with-structured-output` | Typed `result.object` from a supplied schema. |
| `with-approval-gates` | Human approval before sensitive tools execute. |
| `with-memory` | SQLite-backed cross-session memory. |
| `cloudflare-worker` | Deployable Cloudflare Worker (edge) agent on OpenAI. |

The `cloudflare-worker` project ships a `wrangler.toml` with `compatibility_flags = ["nodejs_compat"]` (the framework uses Node built-ins the edge runtime must polyfill) and a `.dev.vars` secret stub (no `.env.example`: Workers read local secrets from `.dev.vars`). Until you replace the `your-key-here` placeholder there, the Worker answers each request with the fix instead of calling OpenAI. It is pinned to OpenAI (fetch-based, edge-safe); persistent memory and shell or filesystem tools are not available on the edge. Run the `dev` script (`wrangler dev`; `start` runs the same) locally and the `deploy` script (`wrangler deploy`) to ship, with the package manager you chose: `npm run dev` and `npm run deploy`, or `bun run dev` and `bun run deploy`.

### Providers

`anthropic` · `openai` · `google` · `groq` · `xai` · `ollama` (local, no key). The `cloudflare-worker` template always uses `openai`.

Without `--provider`, the default is the provider whose API key is already set in your environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY` or `GEMINI_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY`, checked in that order), else `ollama`. `rax init` uses the same rule.

### Flags

| Flag | Description |
| --- | --- |
| `--template=<name>` | `minimal` \| `with-tools` \| `streaming` \| `with-structured-output` \| `with-approval-gates` \| `with-memory` \| `cloudflare-worker` |
| `--provider=<name>` | `anthropic` \| `openai` \| `google` \| `groq` \| `xai` \| `ollama` |
| `--pm=<manager>` | `bun` \| `npm` \| `pnpm` \| `yarn` |
| `--yes` | Skip prompts, accept defaults |
| `--help` | Show help |
| `--version` | Print version |

## Programmatic use

Only needed when a tool or script of yours generates projects. Add the package:

```bash
bun add create-reactive-agent
# or: npm install create-reactive-agent
```

Then call `scaffold`:

```ts
import { scaffold } from "create-reactive-agent";

const result = await scaffold({
  dir: "./my-agent",
  projectName: "my-agent",
  template: "minimal",
  provider: "anthropic",
  packageManager: "bun",
});

console.log(result.files);     // paths written, relative to dir
console.log(result.nextSteps); // commands to run next
```

`scaffold` throws if the target directory exists and is not empty.

## API

| Export | Use it when |
|---|---|
| `scaffold(options)` | You want to write a project to disk. Resolves to `{ dir, files, nextSteps }`. |
| `listTemplates()` / `getTemplate(name)` | You need the template names and descriptions. |
| `renderTemplate(options)` | You want the generated files in memory without writing them. |
| `providerEnvVar` / `providerDefaultModel` / `providerImport` / `providerRuntimeName` | You need the per-provider wiring the templates use. |

## Documentation

- [create-reactive-agent](https://docs.reactiveagents.dev/features/create-reactive-agent/)
- [Quickstart](https://docs.reactiveagents.dev/guides/quickstart/)

## Runtime

Bun >= 1.1.0 (recommended) or Node.js 22.5+.

## License

MIT. See [LICENSE](https://github.com/tylerjrbuell/reactive-agents-ts/blob/main/LICENSE).
