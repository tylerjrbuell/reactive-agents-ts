---
type: audit
status: active
created: 2026-12-05
tags: [adoption, dx, onboarding, scaffolder, cli, stackblitz, feature-freeze]
---

> Part of [[../../Planning/Implementation-Plans/2026-12-05-new-user-path-audit]]. Claims spot-checked by the parent against source (cli.ts default provider, demo.ts hard-coded stats, agents-md.ts tracing advice).

# New-user path audit: P1 (scaffolder), P2 (rax CLI first use), P5 (StackBlitz)

- Auditor: dx-warden (the specialist for first-ten-minutes surfaces), 2026-12-05
- Tested: PUBLISHED packages only. `create-reactive-agent@0.20.1`, `reactive-agents@0.20.1` (`rax v0.20.1`). All projects ran in fresh scratchpad dirs, outside the repo.
- Runtimes: Bun 1.3.10 (`bunx`, `bun install`, `bun start`) and Node v24.14.1 / npm 11.11.0 (`npm create`, `npm install`, `npm run start` via tsx).
- Keyless: no provider keys in the environment. For real runs I used local Ollama with `qwen3:4b`, one run per template (split between Bun and Node), plus one run of StackBlitz demo 01.
- Severity rule (set before testing): **blocks** = the user cannot reach a working first run without outside help. **confuses** = they can, but a step, message or doc misleads. **cosmetic** = noise or polish.
- Caveat: the Bun package cache was warm, so Bun install times (0.3 to 0.4 s) are best case. npm cold install of the first project took 9.6 s; later ones took about 3 s.
- Deviation from the brief: `rax demo` auto-detected Ollama and picked the first listed model (`qwen4:latest`, not the small one) for two live runs. I did not ask for this; the finding is P2-3.

## P1: `create-reactive-agent` scaffolder

All 7 templates scaffold, install and typecheck under both Bun and Node. With the default provider (anthropic) and no key, every Node-runnable template prints one guard line and exits 1. With `--provider=ollama`, every Node-runnable template I ran produced a correct answer.

| Template | Bun: scaffold / install / typecheck / keyless start | Node: scaffold / install / typecheck / keyless start | Ollama run (qwen3:4b) |
|---|---|---|---|
| minimal | 0.05 s / 0.42 s / 0.97 s ok / guard line, exit 1 | 0.77 s / 9.6 s (cold) / 1.08 s ok / guard line, exit 1 | Node: "The capital of France is Paris." 7.5 s |
| with-tools | ok / 0.32 s / ok / guard | ok / ok / ok / guard | Bun: correct, used code-execute, 16.4 s |
| streaming | ok / 0.27 s / ok / guard | ok (ollama variant) | Node: haiku streamed, 21.5 s |
| with-structured-output | ok / 0.26 s / ok / guard | ok / ok / ok / guard | Bun: typed object printed, 12.6 s |
| with-approval-gates | ok / 0.26 s / ok / guard | ok / ok / ok / guard | Bun: paused cleanly off-TTY, 39.9 s (TTY approval not tested) |
| with-memory | ok / 0.31 s / ok / guard | ok (ollama variant) | Node: stored the fact, printed follow-up tip, 4.4 s (one run only, so recall was not tested) |
| cloudflare-worker | ok / 5.7 s / ok / see P1-4 | ok / ok / ok / see P1-5 | n/a (pinned to OpenAI); `wrangler dev` keyless: see P1-3 |

Also checked:
- `--help` and `--version` work.
- An invalid name (`"My Agent"`), an invalid `--template=nope` and a non-empty target dir each print a clear one-line error.
- Interactive prompts were driven through a pty.
- Printed URLs return 200 (`docs.reactiveagents.dev`, `/llms.txt`, `ollama.com`).

| # | Step | Command | Observed (verbatim, short) | Expected | Severity | Owner |
|---|---|---|---|---|---|---|
| P1-1 | Default provider, no key | `bunx create-reactive-agent@0.20.1 x` then `bun start` | `Missing ANTHROPIC_API_KEY: copy .env.example to .env and replace your-key-here with your key (or export the variable), then run the start script again.` | A keyless stranger is defaulted to anthropic. `rax init` instead detects env keys and falls back to ollama (`detectProviderFromEnv`). The guard should at least name the keyless options: `--provider=ollama`, or `rax demo` / `rax run --provider test`. | confuses | `packages/create-reactive-agent/src/cli.ts` (default `"anthropic"` at lines 212 and 223), `src/templates/shared.ts:renderEnvGuard` |
| P1-2 | Install under npm | `npm install` (every template) | `29 vulnerabilities (12 moderate, 17 high)`. Sources: `zod <4.6.6` (high, via `openai@4.104.0` in `@reactive-agents/llm-provider` and `zod-to-json-schema` in reasoning), `@opentelemetry/core <2.8.0` (moderate, via observability) | A fresh scaffold should not show 17 high-severity advisories on the first command | confuses (first impression on HN) | framework deps: `@reactive-agents/llm-provider` (openai SDK v4 pins zod 3), `@reactive-agents/observability` (OTel). Route to release-warden / runtime-warden |
| P1-3 | cloudflare-worker, keyless `wrangler dev` | `bun dev`, then `curl localhost:8799/?q=hi` | `502 {"error":"...Authentication failed for openai ... 401 Incorrect API key provided: your-key*here..."}` and in the wrangler log: `✘ [ERROR] Uncaught Error: Socket is closed ... at WriteStream.write ... at EffectPrimitive.effect_instruction_i0` | (a) The worker should treat `your-key-here` as missing, as the Node templates do, and answer with a one-line remedy without calling OpenAI. (b) The framework should not write to a closed stdout socket under workerd. | confuses (a); confuses (b): an uncaught framework error on the first request | (a) `packages/create-reactive-agent/src/templates/cloudflare-worker.ts`; (b) runtime/observability log writer under workerd (runtime-warden) |
| P1-4 | cloudflare-worker `start` script under Bun | `bun start` | `Started development server: http://localhost:3000` (Bun serves the default `fetch` export; it is not wrangler) | No `start` script for the worker, or `start` aliased to `wrangler dev`. Next steps say `bun dev`. | confuses | `src/templates/shared.ts` (shared `start` script); `cloudflare-worker.ts` `extraScripts` |
| P1-5 | cloudflare-worker `start` under Node | `npm run start` | `> tsx src/index.ts` then exit 0 with no output | Same as P1-4 | confuses | same |
| P1-6 | cloudflare-worker wrangler version | `bun dev` | `⛅️ wrangler 3.114.17 (update available 4.171.0)`, `▲ [WARNING] The version of Wrangler you are using is now out-of-date.` plus the Cloudflare telemetry notice | Pin `wrangler@^4` so the first run shows no warning | cosmetic | `cloudflare-worker.ts` `extraDevDependencies` (`wrangler: ^3.90.0`) |
| P1-7 | cloudflare-worker files | scaffold | Writes both `.dev.vars` (`OPENAI_API_KEY=your-key-here`) and `.env.example` (shared) | One key file. `.env.example` is unused by wrangler and suggests the wrong place for the key. | cosmetic | `shared.ts` / `cloudflare-worker.ts` |
| P1-8 | Interactive prompt, invalid answer | type `banana` at "Which template?" | Silently scaffolds `Template: minimal` | Re-ask, or print "unknown choice, using minimal" | cosmetic | `packages/create-reactive-agent/src/lib/prompts.ts:promptSelect` |
| P1-9 | Bun install note | `bun install` | `Blocked 2 postinstalls. Run \`bun pm untrusted\` for details.` (`@google/genai` no-op preinstall, `protobufjs` postinstall) | Harmless, but newcomers ask about it. Mention it in the README or avoid it. | cosmetic | framework deps (`@google/genai`, `protobufjs` via OTel) |
| P1-10 | AGENTS.md debug instructions | read generated `AGENTS.md` | `Add .withTracing() to the builder, run again, then ... npx rax diagnose cause latest` | Traces are already recorded by default: the minimal template with no `.withTracing()` wrote `~/.reactive-agents/traces/01M93WTRAS...jsonl` containing `"task":"What is the capital of France?"`. The instruction to add tracing is stale. Separately, persisting prompts to the home dir by default is a privacy-default question for the owner. | confuses | `packages/create-reactive-agent/src/templates/agents-md.ts`; default-tracing question goes to runtime-warden / owner |
| P1-11 | Local-model cost line | any Ollama run | `Steps: 1 \| Cost: $0.000000` | `Cost: $0 (local)` | cosmetic | `shared.ts:renderCostHelper` |
| P1-12 | Ollama next steps | scaffold `--provider=ollama` | `ollama pull qwen3:4b   # Ollama must be running` (correct, but a 2.5 GB download with no size note) | Note the size, or skip the step when the model is already pulled | cosmetic | `scaffold.ts` next steps |

## P2: `rax` CLI first use (from a scaffolded project)

`rax` and `rax-diagnose` are both in `node_modules/.bin` after installing `reactive-agents`. They work under Bun and Node (`npx rax ...`).

| # | Step | Command | Observed (verbatim, short) | Expected | Severity | Owner |
|---|---|---|---|---|---|---|
| P2-1 | Help | `rax --help` (off-TTY) | Prints a 12-line ASCII banner, then 30+ commands, including `bench ... (repo checkout only)` and `examples ... (repo checkout only)` | No banner off-TTY (invariant 3, quiet by default). Hide repo-only commands from user help. A short "Quick start" first; it is currently at the bottom. | cosmetic | `apps/cli/src/index.ts` help / banner |
| P2-2 | `rax demo` with no key and no Ollama | `OLLAMA_ENDPOINT=http://127.0.0.1:1 rax demo` | `ℹ No API key detected — showing recorded example output.` ... `✔ 4.2s · 3 steps · 412 tokens · 1 tools` (wall clock was 1.95 s) | A recorded replay must not print fabricated timing and token stats as if live. Label them "recorded". This breaks the honest-claims law. | confuses | `apps/cli/src/commands/demo.ts`, `demo-responses.ts` |
| P2-3 | `rax demo` with Ollama running | `rax demo` (off-TTY) | `Provider: Ollama · qwen4:latest`, `✔ 55.8s · 4 steps`. Off-TTY it takes `models[0]` (`pickOllamaModel`), whatever model is first. | Prefer the small default (`qwen3:4b`, as the scaffolder does) when it is pulled. 56 s for a "see an agent run" demo loses people. | confuses | `apps/cli/src/commands/demo.ts:pickOllamaModel` / `detectOllama` |
| P2-4 | Demo footer | end of `rax demo` | `Install: npm install reactive-agents` / `Scaffold: rax init my-agent` | Skip the install line when run inside a project that already has it | cosmetic | `demo.ts` |
| P2-5 | Keyless run | `rax run "Say hello" --provider test` | `Test response.` / `Duration: 115ms` / `Cost: $0.000000`. No runId printed. | Print the runId and the next command (`rax-diagnose cause <runId>`), so the user diagnoses *their* run. On a machine with other agent processes, `cause latest` resolved to someone else's trace (`01M93X162...`, not my `01M93X44E...`). | confuses | `apps/cli/src/commands/run.ts` |
| P2-6 | Default provider, no key | `rax run "Say hello"` | `✖ Missing API key: ANTHROPIC_API_KEY is not set and no anthropic key is stored.` / `ℹ Set it with: export ANTHROPIC_API_KEY=<your-key>  or save it once: rax keys set anthropic` (exit 2) | Also name the keyless options (`--provider test`, `--provider ollama`), as the framework's own build error does (quickstart line 244) | cosmetic | `apps/cli/src/commands/run.ts` |
| P2-7 | Missing Ollama model | `rax run "Say hello" --provider ollama --model nosuchmodel:1b` | Two long warnings first: `[reactive-agents] Capability fallback fired ... add nosuchmodel:1b to STATIC_CAPABILITIES in @reactive-agents/llm-provider/capability.ts` and `⚠ Capability ... Add "nosuchmodel:1b" to STATIC_CAPABILITIES in @reactive-agents/llm-provider ...`, then the real remedy `Model "nosuchmodel:1b" not found locally. Run: ollama pull nosuchmodel:1b`, printed twice (`✗ [error]` and `✖ Agent execution failed.`) | When `/api/show` says the model is missing, print only the pull remedy. Advice to edit a framework source table is for contributors, not users. | confuses | `packages/llm-provider` capability resolver (llm-provider owner); duplicate line in `apps/cli/src/commands/run.ts` |
| P2-8 | Diagnose a success | `rax-diagnose cause 01M93X44E...` | `cause=none confidence=decisive status=success authority=model-final` / `evidence  run-completed#42 ... deliverable_decision=pass (verified)` / `attribution not-failed (not-failed)` | Readable, but `authority=model-final`, `#42` event indexes and `not-failed (not-failed)` are internal labels. Lead with the plain line "Finished normally". | cosmetic | `packages/diagnose` (harness-warden) |
| P2-9 | Diagnose a failure | `rax-diagnose cause 01M93X51R...` | `cause=provider-error/model-not-found confidence=decisive status=failure` / `meaning   The model provider returned an error` / `next      Check the model name; for Ollama, pull the model first.` | Good: the `next` line gives the remedy. A newcomer can act on it. Same jargon note as P2-8. | cosmetic | `packages/diagnose` |
| P2-10 | Template keyless failure path | minimal (ollama) with Ollama down | `Error: Provider connection failed: Cannot connect to Ollama at http://127.0.0.1:1. Is the Ollama service running?` / `Start it with: ollama serve` | Good: one line, a remedy, no stack trace | ok | n/a |
| P2-11 | `rax init` (documented in the quickstart) | `bunx reactive-agents@0.20.1 init my-agent-app --template with-tools` | Works (0.64 s), `provider: ollama` auto-detected | ok. Note: two scaffolders with two different no-key defaults (see P1-1). | (P1-1) | n/a |

Drift for docs-warden (report only, not edited):
- `apps/docs/src/content/docs/guides/quickstart.mdx:58` says "Run it — `bun run src/agent.ts`". The scaffold writes `src/index.ts` and a `start` script.
- Quickstart line 58 also shows Node as `npx tsx --env-file=.env src/agent.ts`. That fails when `.env` is missing; the scaffolder deliberately avoids it (see the comment in `shared.ts`).

## P5: StackBlitz (`apps/stackblitz`)

Each demo's tracked files (`git ls-files`) were copied to the scratchpad, then `npm install && npm start` ran with no key. All three resolve `reactive-agents@latest` = 0.20.1 and have no `workspace:*` deps. Embed URLs (`stackblitz.com/github/.../tree/main/apps/stackblitz/0N-...`) return 200. Booting inside a WebContainer was **not** verified; that needs a browser.

| # | Step | Command | Observed (verbatim, short) | Expected | Severity | Owner |
|---|---|---|---|---|---|---|
| P5-1 | Keyless start (01, 02, 03) | `npm install && npm start` | 3.6 s install, then the `No provider configured. Add ONE of these in StackBlitz Secrets (Settings icon, left sidebar)` banner, exit 0. Nothing runs. | A "try it in the browser" visitor with no key sees no agent. Offer a keyless mode (the `test` provider, or the recorded run `rax demo` already has) so the first boot shows the stream and receipt. | confuses (the main point of the embed is lost) | `apps/stackblitz/*/src/agent.ts`, `env-setup.ts` |
| P5-2 | Where to put the key | README / `.env.example` vs runtime banner | README and `.env.example`: "Open the `.env` tab, paste a key ... click restart". Banner: "Add ONE of these in StackBlitz Secrets (Settings icon, left sidebar)". End line: "set QUESTION in Secrets". | One instruction. The `.env` flow is the one the files support. I could not confirm that StackBlitz has a "Secrets" sidebar for public GitHub imports. | confuses | `apps/stackblitz/*/src/env-setup.ts:printSetupGuide`, `agent.ts` closing line |
| P5-3 | `.env` tab at boot | embed URL `file=README.md,.env,src%2Fagent.ts` | No `.env` is tracked (only `.env.example`). The `apps/stackblitz/.gitignore` re-includes `!.env` "so it ships in the GitHub repo", but none was added. `.env` exists only after `prestart` runs. | Commit the placeholder `.env` the gitignore comment promises, or open `.env.example`. Unverified in a browser: the editor may open a missing tab at load. | confuses (likely) | `apps/stackblitz/*/` |
| P5-4 | Receipt contradicts summary | 01 with `PROVIDER=ollama MODEL=qwen3:4b` | Good answer, then `verdict: failed 95% (grades the evidence trail, not the answer's truth)` followed by `[ok]   hello run (ollama)` and `All runs completed.` | A "failed 95%" verdict on a correct answer, next to "[ok]", reads as broken. Either the receipt grading is wrong for a no-tool answer, or the demo must explain it. | confuses | receipt grading: runtime / verification (harness-warden + eval-warden, plan item P8); demo wording: `apps/stackblitz/01-hello-agent/src/agent.ts` |
| P5-5 | Iteration line order | same run | `[iteration 1/3] iteration 1/3` printed after the whole streamed answer | Print before the tokens, without the label twice | cosmetic | `01-hello-agent/src/agent.ts` (`IterationProgress` case) / stream event order in runtime |
| P5-6 | Editor typecheck | `npx tsc --noEmit` in 01 | `src/agent.ts(26,15): error TS2591: Cannot find name 'process'. Do you need to install type definitions for node?` (7 errors) | Add `@types/node` to devDependencies. StackBlitz shows red squiggles in the first file a visitor opens. | confuses | `apps/stackblitz/*/package.json`, `tsconfig.json` |
| P5-7 | Node floor | `start: npx tsx --env-file-if-exists=.env` with `engines >=22.5.0` | `--env-file-if-exists` needs Node >= 22.9 (the scaffolder's `shared.ts` comment records this) | Raise the engines floor or load `.env` in code. Unverified: which Node the WebContainer runs. | cosmetic (risk) | `apps/stackblitz/*/package.json` |
| P5-8 | npm audit | `npm install` | same 29 vulnerabilities as P1-2 | as P1-2 | (P1-2) | framework deps |

## Ranked top 10 fixes

1. **Keyless first run in the scaffolder** (P1-1). With no key, default to ollama (or detect env like `rax init`). Make the guard line name `--provider=ollama` and `npx rax demo`. One default across `npm create` and `rax init`. Owner: create-reactive-agent (dx-warden).
2. **17 high npm audit advisories on a fresh install** (P1-2, P5-8). Bump `openai` (zod 3 to a patched zod) and the OTel exporters, then re-check `npm audit` in the release gate. Owner: llm-provider / observability, via release-warden.
3. **StackBlitz shows nothing without a key** (P5-1). Add a keyless replay or `test` provider path so the embed always streams something. Owner: apps/stackblitz (dx-warden).
4. **Receipt says "failed 95%" on a correct answer** (P5-4), shown next to "[ok]". Fix the grading or the wording before any traffic. Owner: harness-warden + eval-warden (plan P8), then the demo text.
5. **`rax demo` recorded mode prints fabricated stats** (P2-2), and **live mode picks the first Ollama model** (P2-3). Label recorded output honestly; prefer `qwen3:4b`. Owner: apps/cli (dx-warden).
6. **Cloudflare-worker template** (P1-3, P1-4, P1-5, P1-6, P1-7). Add a placeholder-key guard in `fetch`. Remove or redirect `start`. Bump to `wrangler@^4`. Drop `.env.example`. Investigate the `Socket is closed` uncaught error under workerd (runtime-warden). Owner: create-reactive-agent (dx-warden) + runtime-warden.
7. **`rax run` should print the runId and the diagnose command** (P2-5), and name keyless options on a missing key (P2-6). Owner: apps/cli (dx-warden).
8. **Missing-model output buries the remedy under contributor advice** (P2-7). Print only `ollama pull <model>` when the probe says the model is absent; de-duplicate the error line. Owner: llm-provider owner + apps/cli.
9. **StackBlitz setup instructions disagree** (P5-2, P5-3, P5-6). Use one key location; ship the placeholder `.env`; add `@types/node`. Owner: apps/stackblitz (dx-warden).
10. **Stale AGENTS.md tracing advice, and default trace persistence of prompts** (P1-10). Fix the AGENTS.md text (dx-warden). Ask the owner whether default-on local traces with task text match "private by default" (runtime-warden). Fold in the docs drift (quickstart `src/agent.ts`, `--env-file`) for docs-warden.

Not covered: interactive approval on a TTY (with-approval-gates), cross-run recall (with-memory, which needs a second model run), StackBlitz boot inside a real WebContainer, pnpm and yarn.
