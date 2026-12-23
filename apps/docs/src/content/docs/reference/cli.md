---
title: CLI Reference
type: reference
description: 'Command reference for Rax, the CLI for Reactive Agents.'
topic: cli
updated: "0.23"
related:
  - guides/cli-artisan
  - reference/cli/run
  - reference/cli/diagnose
  - guides/durable-execution
---

`rax` is the artisan command line for Reactive Agents.

`Rax` stands for **Reactive Agents Executable**.
Think of it as the Reactive Agents equivalent of Laravel's Artisan CLI.

Use it to scaffold projects, run and stream tasks, inspect runtime state, serve agents over A2A or MCP, and deploy.

For workflow-first onboarding, start with [Rax CLI](/guides/cli-artisan/).

## Runtime

`rax` runs on **Bun (recommended) or Node.js 22.5+**. On older Node versions it exits with a message naming the required version.

A few commands need Bun itself. On Node, if Bun is installed, `rax` re-runs the command under Bun; if not, it prints one line asking you to install Bun:

| Command | Needs Bun because |
|---------|-------------------|
| `rax cortex` | The Cortex server runs on Bun |
| `rax examples suite`, `rax examples demo` | They run TypeScript example sources directly (`rax examples list` works on Node) |

`rax dev` uses Bun when it is installed and otherwise falls back to the project's local `tsx` (`npm install -D tsx`).

## Commands

### `rax init`

Create a new Reactive Agents project.

```bash
rax init <name> [--template minimal|with-tools|streaming|with-structured-output|with-approval-gates|with-memory|cloudflare-worker]
                [--provider anthropic|openai|google|groq|xai|ollama]
```

Both flags take their value as `--flag value` or `--flag=value`, and may come before or after the name:

```bash
rax init my-agent --template with-tools
rax init --template=streaming --provider=openai my-agent
```

**Project name:** used as the directory name and `package.json` `name`; must use lowercase letters, digits, `-`, `_`, and `.`, starting with a letter or digit (no spaces or path separators).

**Provider:** defaults to the first set key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`/`GEMINI_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY`), falling back to `ollama`. `gemini` aliases `google`. `test` and `litellm` are rejected. `cloudflare-worker` always uses `openai`.

**Templates:**

`rax init` delegates to the `create-reactive-agent` template engine. All templates install the single unified `reactive-agents` package — no need to install individual `@reactive-agents/*` packages separately.

| Template                  | What's scaffolded                                                          |
|---------------------------|----------------------------------------------------------------------------|
| `minimal` (default)       | `reactive-agents` + single-file agent. No tools. Best starting point.       |
| `with-tools`              | Agent with built-in tools (web-search, http-get, file I/O, code-execute)    |
| `streaming`               | Token-by-token streaming via `agent.runStream()`                            |
| `with-structured-output`  | Typed structured output - declare a schema, read `result.object`            |
| `with-approval-gates`     | Human-in-the-loop - pause on sensitive tool calls for approval              |
| `with-memory`             | Cross-session memory (SQLite) - the agent remembers across runs             |
| `cloudflare-worker`       | Deployable Cloudflare Worker (edge) agent on OpenAI, with wrangler config   |

Unknown flags (e.g. `rax init --typo my-agent`), invalid values, missing flag values, or extra positional arguments exit `1` without creating files.

Generated `src/index.ts` imports `"reactive-agents"`. Run `bun install` (or `npm install`) and copy `.env.example` to `.env`. Each template also writes `AGENTS.md` (pointing coding agents to `llms.txt` and `.md` docs) and `.mcp.json` (registering the pinned [`reactive-agents-docs` MCP server](/guides/agent-skills/#use-the-docs-mcp-server)). See [What gets scaffolded](/features/create-reactive-agent/#what-gets-scaffolded).

### `rax create agent`

Generate an agent file from a recipe, or use `--interactive` for guided scaffolding.

```bash
rax create agent <name> [--recipe basic|researcher|coder|orchestrator]
rax create agent <name> --interactive
```

**Recipes:**

| Recipe | What It Generates | Built-in toolset |
|--------|------------------|------------------|
| `basic` | Minimal agent with LLM only | none |
| `researcher` | Agent with memory + reasoning | `research`: web-search, http-get, grep |
| `coder` | Agent with reasoning and a coding system prompt | `read`: file-read, list-directory, grep (read-only) |
| `orchestrator` | Agent with memory + reasoning and an orchestrator system prompt | `research`: web-search, http-get, grep |

The toolset is set in the generated file as `.withTools({ builtins: "research" })` or `.withTools({ builtins: "read" })`. The `coder` recipe cannot write files; change it to `builtins: "file"` to let the agent write and edit files too.

**Interactive mode:** `--interactive` launches a TTY wizard prompting for agent name, provider (`anthropic`, `openai`, `gemini`, `groq`, `xai`, `ollama`), recipe, and features (collected for the session; generated code depends only on the recipe in `apps/cli/src/generators/agent-generator.ts`).

```bash
$ rax create agent my-agent --interactive
✔ Created: src/agents/my-research-agent.ts
```

### `rax run`

Run an agent with a one-shot prompt, or a prompt piped on stdin. The process follows the agent process contract: the answer goes to stdout, logs go to stderr, signals control the run, and the exit code says how it ended.

```bash
rax run "Explain quantum computing" --provider anthropic --model claude-sonnet-4-6
echo "List the files in this folder" | rax run --tools
rax run --agent helper.agent.json "Plan a trip"
rax run --tools --workspace ./my-app --terminal --approve ask "Fix the failing test"
```

`--workspace`, `--terminal` and `--approve` scope the tools and gate mutating calls; `rax run` never asks for approval on the terminal unless you pass `--approve ask`. Options, agent files, signals and exit codes: [rax run](/reference/cli/run/).

### `rax demo`

Run one demo task (an agent fetches the top Hacker News stories and summarizes them) with the first detected provider: local Ollama, then an Anthropic, OpenAI, or Google API key. Google Gemini is selected as the `gemini` provider.

- **Ollama:** the demo uses `qwen3:4b` when it is pulled, else the smallest pulled chat model. On a terminal with several models pulled, you can pick one; Enter keeps that default.
- **No provider:** with no API key and no local Ollama, `rax demo` prints a recorded example, labelled as such, and calls no model. It prints no duration, step or token figures, because no model ran. For a live run, start Ollama (`ollama pull qwen3:4b`) or set a key and run `rax demo` again.

```bash
rax demo
rax demo --help
```

`--help` (or `-h`) prints the help and exits without running the demo or calling a model. The closing lines suggest next steps: the install command (left out inside a project that already depends on `reactive-agents`), `rax init my-agent`, and the keyless run `rax run "Say hello" --provider test`.

### `rax examples`

Run the offline-capable example suite or launch a standalone demo.

```bash
rax examples suite [--offline] [--filter <category>] [<numbers>...]
rax examples list
rax examples demo <name> [--provider <provider>] [--model <model>] [--port <port>]
```

`suite` and `demo` need Bun (see [Runtime](#runtime)). Both run from a repository checkout only: the published CLI does not ship the example sources, and each exits with a message that says so.

- `suite --offline` runs examples that need no provider credentials. `--filter` selects a category; numeric arguments run selected numbered examples.
- `list` prints available standalone demos.
- `demo island-sim` starts the survival simulation UI. `--provider`, `--model`, and `--port` pass through to demos that support them.

```bash
rax examples suite --offline
rax examples demo island-sim --provider ollama --model cogito:14b --port 3007
```

See the [Examples Catalog](/guides/examples/) for the runnable examples and demos.

### Cortex (companion studio)

The Cortex server (`rax cortex`) requires Bun (see [Runtime](#runtime)); control-plane client subcommands (`rax cortex <noun> [verb]`) work on both Bun and Node 22.5+.

```bash
bun add @reactive-agents/cortex && rax cortex    # Starts UI + API on http://127.0.0.1:4321
rax cortex [--port <n>] [--host <addr>] [--no-open] [--data-dir <dir>] [--migrate] [--mcp] [--mcp-scopes read,write]
rax run "Research topic" --cortex --provider anthropic
```

**Control-plane operations (`/api/ops`):**

```bash
rax cortex status --json                           # Shorthand for status.get
rax cortex runs list --limit 10 --json             # Auto-normalizes kebab-case to camelCase
rax cortex autonomic get bot_123 --json            # Positional ID recovery
rax cortex autonomic create --input @agent.json    # JSON payload from @file or stdin (-)
rax cortex runs list --help                        # Live plain-prose schema help
```

- **URL / token precedence:** `--url` -> `CORTEX_URL` -> `http://127.0.0.1:4321`; `CORTEX_RUN_TOKEN` -> `CORTEX_TOKEN` -> trimmed `0600` file at `<CORTEX_DATA_DIR || ~/.reactive-agents/cortex>/token` (`Authorization: Bearer <token>`).
- **Healing & exit codes:** Placeholders (`<id>`), typos, and synonyms return at most 3 lines ending in `next: rax cortex ...`. Exit codes: `0` success, `2` usage/healer/validation (`400`), `3` auth/scope/`approval_required` (`401`/`403`), `1` network/not-found (`404`)/server error.

| Variable | Purpose |
|----------|---------|
| `CORTEX_PORT` | Listen port (default `4321`; `--port`) |
| `CORTEX_HOST` | Listen address (default `127.0.0.1`; `--host`). Non-loopback binds require `CORTEX_TOKEN` |
| `CORTEX_TOKEN` | Bearer token for `/api/*`, `/ws/*`, and `/api/ops` (cookie via `/?token=<token>`) |
| `CORTEX_RUN_TOKEN` | Scoped run token for `/api/ops` (overrides `CORTEX_TOKEN` and token file; destructive ops return `403 approval_required`) |
| `CORTEX_DATA_DIR` | Directory checked for the `0600` operator `token` file (falls back to `REACTIVE_AGENTS_CORTEX_DIR`, then `~/.reactive-agents/cortex`) |
| `CORTEX_ALLOWED_HOSTS` | Extra comma-separated `Host`/`Origin` names allowed |
| `CORTEX_NO_OPEN` | Set to `1` to skip opening a browser (`--no-open`) |
| `CORTEX_URL` | Base URL for agent ingest and `rax cortex <noun> <verb>` |
| `REACTIVE_AGENTS_CORTEX_DIR` | Data folder (`--data-dir`; default `~/.reactive-agents/cortex`). See [Where Cortex keeps its data](/features/cortex/settings-and-keys/#where-cortex-keeps-its-data) |
| `REACTIVE_AGENTS_CORTEX_MIGRATE` | Set to `1` to copy legacy `./.cortex` into the per-user folder (`--migrate`) |

### `rax serve`

Serve an agent over A2A (default) or MCP. With `--protocol mcp`, MCP hosts such as Claude Code, Cursor and Codex call the agent as one tool, `run_agent`, over streamable HTTP (default `http://127.0.0.1:3001/mcp`) or stdio.

```bash
rax serve --name researcher --provider anthropic --with-tools --port 4000      # A2A on port 4000
rax serve --agent researcher.agent.json --protocol mcp                         # MCP over HTTP
rax serve --agent researcher.agent.json --protocol mcp --transport stdio       # MCP over stdio (the host starts it)
rax serve --agent researcher.agent.json --protocol mcp --response-format json --run-timeout-ms 60000   # JSON text block, 60 s per run
```

The provider key comes from its environment variable, else from [`rax keys`](/reference/cli/keys/). `--agent` files follow the same [trust and endpoint rules](/reference/agent-file/#run-a-file-from-the-cli) as `rax run`, with `--trust-file` and `--allow-file-endpoint`. When tools are on and the bind address is not loopback, `rax serve` prints a warning naming the tools every token holder can use; `--expose-tools` silences it. `--response-format <text|json>` and `--run-timeout-ms <ms>` apply to MCP only (over HTTP and stdio); with `--protocol a2a` they exit `2`. `--steering` lists the opt-in `steer_run` tool ([steer a live run](/guides/serve-over-mcp/#steer-a-live-run)); over HTTP it needs `RA_MCP_TOKEN` or `--allow-unauthenticated-steering`, else it exits `2`. Options, `RA_A2A_*` and `RA_MCP_*` environment variables, endpoints, host config and exit codes are on [rax serve](/reference/cli/serve/). Host setup: [Serve an agent over MCP](/guides/serve-over-mcp/).

### `rax discover`

Fetch and display the Agent Card from a remote A2A-compatible agent server.

```bash
rax discover <url>
```

Fetches `GET <url>/.well-known/agent.json` and pretty-prints the agent's name, description, capabilities, and supported skills.

**Example:**

```bash
rax discover http://localhost:3000
```

```
Agent Card: researcher
  Provider: anthropic (claude-sonnet-4-6)
  Capabilities: streaming, tools
  Skills: web-search, file-write
  Endpoint: http://localhost:3000
```

### `rax deploy`

Deploy an agent using a provider adapter (local Docker, Fly.io, Railway, Render, Cloud Run, DigitalOcean).

```bash
rax deploy up [--target local|fly|railway|render|cloudrun|digitalocean] [--mode daemon|sdk] [--dry-run]
rax deploy down|status|logs [--target <target>]
```

Options, provider CLI contracts, the always-on daemon settings and the Cloud Run auth default are on [rax deploy](/reference/cli/deploy/).

### `rax dev`

Run your local entrypoint in watch mode.

```bash
rax dev [--entry src/index.ts] [--no-watch]
```

Default entrypoint is `src/index.ts`. Use `--entry` if your project uses a different file.

`rax dev` runs the entry with Bun (`bun --watch run`) when Bun is installed. Without Bun, it uses the project's local `tsx` (`tsx watch`); install it with `npm install -D tsx`. With neither, it exits with a message.

### `rax eval`

Run an evaluation suite from a JSON dataset file using `@reactive-agents/eval`. `JudgeLLMService` stays isolated from the system under test and rejects identical `judge.model === sutModel` pairings.

```bash
rax eval run --suite <path> [--provider anthropic|openai|ollama|gemini|litellm|groq|xai|test] [--agent <name>] [--output <EvalRun.json>]
```

- `--suite <path>` — required suite JSON path.
- `--provider <name>` — defaults to `test` (mock, no model calls); unknown providers exit `1`.
- `--agent <name>` — agent config label recorded on the run (default: `default`).
- `--output <path>` — write the serialized `EvalRun` JSON for use with `rax eval gate`.

Suites also support four deterministic `RunLedger` projection dimensions (`context-efficiency-ratio`, `verification-cost-overhead`, `trajectory-recovery-rate`, `memory-hygiene-index`) with zero LLM calls. `rax eval --help` prints usage and exits `0`.

### `rax eval gate`

Run the unified C4 lift/regression gate on BYO `EvalRun` files, a live BYO suite against a baseline, or a multi-variant report (`EvalGateReport` / `SessionReport`). Works from an npm install with no repository-only dependencies.

Exit codes: `0` on pass (`default-on`, or `opt-in` without `--strict`), `1` on `reject` (or non-`default-on` with `--strict`), `2` when no tiers/cases are comparable or `--activations 0`.

```bash
rax eval gate --baseline <EvalRun.json> --candidate <EvalRun.json> [--metric <dim>] [--min-lift <pp>] [--max-tok <pct>] [--max-regression <pp>] [--strict] [--json]
rax eval gate --suite <suite.json> --baseline <EvalRun.json> [--provider <name>] [--agent <name>] [--strict] [--json]
rax eval gate --report <Report.json> --baseline <variantId> --candidate <variantId> [--metric <dim>] [--min-lift <pp>] [--max-tok <pct>] [--min-tiers <n>] [--min-runs <n>] [--token-leg <raw|billed>] [--strict] [--json] [--ledger <path> --weakness <t> --hypothesis <t> --weakness-ref <id> --activations <n>]
```

- `--json` emits `{ schemaVersion, passed, exitCode, verdict, policy }` instead of the human-readable receipt table.
- `--strict` exits `1` unless the decision is `default-on`.
- `--ledger <path>` appends outcomes to an improvement ledger (`rax eval ledger --path <path>` prints it). Only a missing file starts a new ledger; a file that exists but is unreadable, invalid JSON or the wrong shape makes the command exit `1` without writing, so recorded history is never replaced. `rax eval ledger --path` fails the same way instead of printing an empty ledger.

### `rax playground`

Launch an interactive agent REPL session.

```bash
rax playground [--provider <provider>] [--model <model>] [--tools] [--reasoning] [--stream]
```

Use `/help` and `/exit` inside the session.

### `rax inspect`

Inspect local deployment/runtime signals for an `agentId`.

```bash
rax inspect <agent-id> [--logs-tail 200] [--json]
```

This checks Docker/Compose availability, prints compose status, and scans recent logs for the `agentId`.

### `rax diagnose`

Forensic CLI for recorded JSONL traces: `list`, `replay`, `replay-run`, `grep`, `diff`, `debrief`, `signals`, `cause` and `attribute`. The full subcommand reference, including how `cause` and `attribute` classify a run, is on [rax diagnose](/reference/cli/diagnose/).

### `rax ps`

List durable runs (see [Durable execution](/guides/durable-execution/) and the [process model](/features/process-model/#cli-rax-ps-and-rax-attach)) across every `~/.reactive-agents/*/runs.db`, plus every `$REACTIVE_AGENTS_RUNS_DIR/*/runs.db` when that variable is set, newest first. A database found under both is listed once.

```bash
rax ps [--db <path>] [--all]
```

- By default only non-terminal runs are shown: `paused`, `awaiting-approval` and `awaiting-interaction` are alive, blocked on a resume or a decision. `completed` and `failed` are hidden until you pass `--all`.
- `--db <path>` scans one RunStore database and skips the glob discovery.
- Output columns are `RUN ID`, `STATUS`, `AGENT` and `TASK` (truncated to 60 characters). A forked run carries a `[FORKED-FROM <runId>@<iteration>]` note.
- With no databases it prints `No RunStore databases found...`; with no matching runs it prints `No active runs. Pass --all to include completed/failed.`

### `rax attach`

Watch one durable run until it ends.

```bash
rax attach <runId> [--db <path>]
```

Without `--db` it looks for the run in the same databases as [`rax ps`](#rax-ps): `~/.reactive-agents/*/runs.db` and, when set, `$REACTIVE_AGENTS_RUNS_DIR/*/runs.db`. It polls the RunStore once a second and prints a `status:` line and an `iteration:` line (the latest checkpoint) each time either changes. It exits when the run reaches `completed` or `failed`. `Ctrl-C` detaches and leaves the run going. If the run id is not found after 10 polls (about 10 seconds) it exits with code 1; find ids with `rax ps --all`.

### `rax trigger`

:::note[Terminology and aliases]
[Glossary](/reference/glossary/) terms: **Bot** = Autonomic (`autonomic.*`, [`rax bot`](#rax-bot)); **Trigger**, **Automation** = Reflex (`reflex.*`, [`rax reflex`](#rax-reflex)). `rax autonomic` is a deprecated alias of `rax reflex`. `rax trigger` below is a separate dry-run simulator.
:::

Dry-run trigger simulation over `StimulusEvaluated` history (zero LLM calls, timers, or writes).

```bash
rax trigger simulate [--rule <id>] [--rule-config <path>] [--since <window>] [--db <path>] [--json]
```

- `--rule <id>` — filter facts by rule id.
- `--rule-config <path>` — JSON file with `StimulusRuleConfig` combinators (`dedupe`, `debounce`, `edgeTrigger`, `quietHours`). Function-valued fields (`precheck`, `cancelOn`, `dedupe.key`, `debounce.key`, `edgeTrigger.stateHash`) are rejected.
- `--since <window>` — trailing duration (`ms`, `s`, `m`, `h`, `d`; e.g. `30m`, `24h`, `7d`).
- `--db <path>` — scan one RunStore database instead of [`rax ps`](#rax-ps) discovery.
- `--json` — emit JSON with `ruleId`, `since`, `sinceMs`, `dbPaths` (plus `ruleConfigPath` and `ruleConfig` with `--rule-config`), totals, breakdowns, and samples.
- `--help` (`-h`) prints usage and exits `0`.

### `rax bot`

Manage durable `WorkItem` records, `DecisionGate` approvals, stimuli, and `BotHome` manifests.

```bash
rax bot create <id> [options] [--propose] [--json]
rax bot list [--dir <dir>] [--local] [--url <url>] [--json]
rax bot item add --agent <id> --title <text> [--id <id>] [--status <s>] [--db <path>] [--json]
rax bot item set <id> --expected-version <n> --status <s> [--db <path>] [--json]
rax bot item done <id> --expected-version <n> [--reason <text>] [--db <path>] [--json]
rax bot inbox [--agent <id>] [--status <s>] [--gate-status <s>] [--outcome <o>] [--limit <n>] [--db <path>] [--json]
rax bot show <workItemId> [--db <path>] [--json]
rax bot answer <gateId> [--decision approved|denied] [--answer <text>] [--note <text>] [--by <actor>] [--db <path>] [--json]
rax bot validate <manifest-path> [--json]
```

- `create <id>` validates via `compileBotHomePolicy`; `--propose` opens a `DecisionGate` instead of writing.
- `list` validates manifests in `--dir` (default `.reactive-agents/bots`).
- `item add|set|done` manages `WorkItem` state with `--expected-version` concurrency.
- `inbox` / `show` / `answer` / `validate` inspect and decide `RunStore` facts (`--limit` default `20`, max `200`). All support `--json` and `--help`.

### `rax reflex`

Manage stimulus rules and inspect `StimulusEvaluated` and `DurableWait` records.

```bash
rax reflex trigger-options [--json]
rax reflex create <ruleId> [options] [--propose] [--json]
rax reflex list [--dir <dir>] [--local] [--url <url>] [--json]
rax reflex runs [--rule <id>] [--outcome <o>] [--wait-status <s>] [--since <window>] [--limit <n>] [--db <path>] [--json]
```

`rax autonomic` is a deprecated alias for `rax reflex`. It prints a one-line deprecation notice on stderr only, so stdout and `--json` output stay clean, then runs the matching `rax reflex` subcommand. For persistent bots use [`rax bot`](#rax-bot) or `rax cortex autonomic`.

#### Cortex or local

Without `--local`, `rax reflex list` and `rax bot list` first probe Cortex (about 300 ms). The probe needs a token (`CORTEX_RUN_TOKEN`, `CORTEX_TOKEN` or the token file). The URL comes from `--url` or `CORTEX_URL`, default `http://127.0.0.1:4321`. When Cortex answers, the command uses `/api/ops` (`reflex.list`, `autonomic.list`). Otherwise, or with `--local` (no network at all), it uses the local file and `RunStore` path. All other subcommands are local-only.

### `rax agent-context`

Emit a machine-readable CLI schema summary (read-only).

```bash
rax agent-context [--command <name>] [--json]
```

### `rax trace`

Read a JSONL trace file written by `.withTracing()`. For forensic analysis of recorded runs use [`rax diagnose`](/reference/cli/diagnose/).

```bash
rax trace inspect <path>      # run id, event/iteration/token totals, interventions, max entropy, then a timeline
rax trace compare <a> <b>     # iterations, tokens, interventions and max entropy for two traces, side by side
```

`inspect` prints one timeline line per `entropy-scored`, `intervention-dispatched`, `intervention-suppressed` and `strategy-switched` event. `compare` treats `<a>` as the baseline and `<b>` as the candidate, with a delta for iterations and tokens.

### `rax skills`

Export, import and list the learned skills in an agent's memory database. Skills move as `SKILL.md` files. See [Agent skills](/guides/agent-skills/) and [Memory](/guides/memory/) for how skills are learned and shared.

```bash
rax skills export --agent <id> [--name <skill>] [--out <file|dir>]
rax skills import <file> --agent <id> [--rebind <newAgentId>] [--regenerate-id]
rax skills list --agent <id>
```

- `export` writes one skill, or all of them when `--name` is omitted. With no `--out` it prints to stdout. Several skills (or an `--out` that is a directory) produce `<skill-name>.SKILL.md` files in that directory. It exits with code 1 if the memory database or a matching skill does not exist.
- `import` stores the skill under `--agent`, or under `--rebind` if given. `--regenerate-id` gives it a fresh id.
- `list` prints name, version, confidence, success rate, use count and task categories per skill.
- All three accept `--db <path>` to override the memory database, which defaults to `~/.reactive-agents/memory/<agent>/memory.db`.

### `rax keys`

`rax keys set|list|remove <provider>` manages saved provider API keys in the per-user key store (`~/.reactive-agents/keys`), shared with Cortex. `rax run`, `rax serve` and `rax playground` use a saved key when the provider's environment variable is not set. `rax keys` never echoes an argument that looks like a key, for example a key pasted where the provider name goes. Details and exit codes: [rax keys](/reference/cli/keys/).

### `rax mcp`

Manage OAuth credentials for remote MCP servers: `rax mcp login <name|--url <endpoint>>`, `rax mcp logout <name|--url <endpoint>>` and `rax mcp status`. `<name>` resolves against `.rax/mcp.json` in the current directory (or `--mcp-config <path>`). `status` never prints tokens.

`rax mcp login` never takes a client secret as an argument, because arguments stay in shell history and are visible in `ps`. For a confidential OAuth client, set `RA_MCP_CLIENT_SECRET`, or pass `--client-secret-stdin` and pipe the secret in or type it at a hidden prompt. `--client-secret <value>` exits `2` without echoing the value.

```bash
printf '%s' "$SECRET" | rax mcp login my-calendar --client-id my-app --client-secret-stdin
```

Flags, the grant types and where tokens are stored are in the [MCP OAuth guide](/guides/tools/mcp-oauth/#rax-mcp-login--logout--status).

`rax mcp status` lists each stored login:

```text
$ rax mcp status

══ MCP OAuth credentials ══
  Name: my-calendar
  Resource: https://mcp.example.com/mcp
  Status: signed-in
  Scope: calendar.read calendar.write
  Expiry: expires in 3599s
  Refresh token: yes
```

`Name` appears when the login recorded one (`rax mcp login <name>`, a Cortex sign-in); a `--url` login has none. `Expiry` is `expires in <seconds>s`, `expired`, or `unknown`. With no logins it prints `No stored MCP OAuth credentials.` The store is `~/.reactive-agents/mcp-auth/`, or `REACTIVE_AGENTS_MCP_AUTH_DIR` when set.

### `rax bench`

Run the benchmark suite. It needs the private `@reactive-agents/benchmarks` package, so it works only inside a checkout of the reactive-agents-ts repository; elsewhere it exits with an explanatory error.

```bash
rax bench [--provider <name>] [--model <id>] [--tier <a,b,...>] [--timeout <seconds>] [--log-level silent|progress|verbose] [--output <file>]
rax bench --session <name> [--log-level ...] [--output <file>]
```

- Without `--session`, `--provider` defaults to `test` (the mock provider; other values are `anthropic`, `openai`, `gemini`, `groq`, `xai`, `ollama`, `litellm`). `--tier` takes a comma-separated list; `--timeout` is in seconds.
- With `--session`, the named session decides providers and models. Valid names: `regression-gate`, `real-world-full`, `local-models`, `competitor-comparison`, `frontier-spot-check`. An unknown name lists them and exits with code 1. A session that uses only Ollama models defaults `BENCH_JUDGE_PROVIDER` to `ollama` unless you set it.
- `--log-level` defaults to `progress`. `--output` writes the JSON report to that file.
- `--help` (or `-h`) prints the options and exits without starting a run.
- Any other call without `--session` starts a run. Live providers cost real tokens.

### `rax version`

```bash
rax version
rax --version
rax -v
```

### `rax help`

```bash
rax help
rax --help
rax -h
```

The help opens with a **Quick start** of three commands that work from an npm install with no API key (`rax demo`, `rax init my-agent`, `rax run "Say hello" --provider test`), then lists the commands. The repository-checkout-only commands, [`rax bench`](#rax-bench) and [`rax examples`](#rax-examples), still run but are not listed. The Rax banner prints only on a terminal, so piped help (`rax --help | less`, CI, a coding agent reading the output) is the text alone.
