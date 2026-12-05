---
type: audit
status: active
created: 2026-12-05
tags: [adoption, docs, readme, onboarding, local-models, feature-freeze]
---

> Part of [[../../Planning/Implementation-Plans/2026-12-05-new-user-path-audit]]. Parent spot-checked: runner.ts default tier (local/mid, never large) and README Quick Start (no type=module step, metadata comment).

# New-user path audit, P3/P4: docs entry pages and READMEs

- Version tested: published `reactive-agents@0.20.1` (also `create-reactive-agent@0.20.1`). The published npm README is byte-identical to `packages/reactive-agents/README.md` (`npm view reactive-agents readme` diffed empty).
- Environment: Linux, Bun 1.3.10, Node v24.14.1, TypeScript 5.9.3 (from `bun init`), Ollama local with `qwen3:4b` and `qwen3:14b` pulled. No frontier keys were set.
- Scratch dirs: `qs-bun` (bun init + bun add), `qs-npm` (npm init + `npm pkg set type=module` + tsx/typescript), `scaf-bun` (`bunx reactive-agents init`), `scaf-npm` (`npx reactive-agents init`, `npm create reactive-agent`), `readme-npm` (README literal on Node). Every node_modules folder was deleted afterwards.
- Method: each TypeScript block was saved as its own file and typechecked (`tsc --noEmit`, bun-init tsconfig with `moduleResolution: bundler`, `strict`). Blocks that need Ollama or the test provider were run once each. Blocks that need a frontier key were marked "needs key, not run" and only typechecked; their no-key path was run once to check the documented error. All 134 unique links were checked with `curl -L` (npmjs.com returns 403 to curl, so those 12 packages were confirmed with `npm view` instead) and every docs `#fragment` was checked against the live page's `id=`.
- Severity rule (set before testing): **blocks** = a reader who follows the page cannot get a working result. **confuses** = they can, but a block, its output or a claim misleads them. **cosmetic** = polish.
- Side effect to know about: every run writes a trace to `~/.reactive-agents/traces/` (this is the "every run writes a trace" claim, verified true). `rax diagnose cause latest` worked from the scratch project.

## Summary

Every TypeScript block on the six pages typechecks against the 0.20.1 types, apart from fragments that have no import (listed below). Every Ollama block ran to `success: true`. All links and anchors resolve. The failures sit around the code, not in the API:
- the root README's Quick Start fails on Node;
- the cookbook's Step 4 never creates the `notes.md` it reads;
- two pages say a skipped context profile falls back to the `"large"` tier, but the code picks `local` for Ollama;
- `console.log(result.metadata)` prints hundreds of lines where the comment promises four fields;
- one probe found a harness false success (reported to the code owner, below).

## 1. guides/quickstart.mdx

| Block or claim | Observed (verbatim, short) | Expected | Severity | Owning file:line |
|---|---|---|---|---|
| Step 1 scaffold `bunx reactive-agents init my-agent-app --template with-tools`, then `bun install` and `bun start` | Created 8 files with `(provider: ollama)`. `bun start` exit 0, printed the answer plus `Steps: 4 \| Strategy: reactive \| Cost: $0.000000` in 102 s. `bun run typecheck` exit 0 | Works | ok | quickstart.mdx:77 |
| Step 1 npm `npx reactive-agents init ...` | `"start": "tsx src/index.ts"`, Next Steps say `npm run start`. Matches line 91 | Works | ok | quickstart.mdx:84,91 |
| Scaffold vs Steps 2-4 | The scaffold writes `src/index.ts` and defaults to Ollama (`.env.example`: `# Ollama runs locally — no API key needed.`). Step 2 still says `cp .env.example .env # then replace your-key-here`, Step 3 says "Create `src/agent.ts`" and Step 4 says `bun run src/agent.ts` | One path: scaffold users edit `src/index.ts` and run `bun start`; the Ollama scaffold has no key to replace | confuses | quickstart.mdx:137-143, 169, 292 |
| "the shorter `rax` alias works: `rax init ...`" | `rax` is only on PATH through `npx rax` or `bunx rax`, or inside package scripts. Typed bare in a shell after a local install it is not found (the local bin is `node_modules/.bin/rax`) | `npx rax init ...` / `bunx rax init ...` | cosmetic | quickstart.mdx:91 |
| Manual bun path (`bun init -y`, `bun add reactive-agents`) | Installs 245 packages in 3 s. `Blocked 2 postinstalls` (`@google/genai` no-op preinstall, `protobufjs`). Runs fine | Works. The note is optional | cosmetic | quickstart.mdx:113-115 |
| Manual npm path | Works. The npm install prints `29 vulnerabilities (12 moderate, 17 high)` (`npm audit --omit=dev`: `zod <4.6.6` high, `@opentelemetry/core <2.8.0` moderate) | A clean audit on a fresh install, or a note | confuses (trust) | dependency tree, owner: release/runtime wardens |
| Step 3 Anthropic, declarative and builder (needs key, run without a key to check the documented error) | Exit 1: `AgentRunError: Missing ANTHROPIC_API_KEY for provider "anthropic": no model call was made. Set ANTHROPIC_API_KEY ...`. Bun prints no stack trace. Node prints `node:internal/modules/run_main:107 triggerUncaughtException` plus `[AgentRunError: ...]` | Matches the caution box. The message is printed twice (`✗ [error] ...` and then `AgentRunError: ...`) | cosmetic | quickstart.mdx:240-245 |
| Step 3 Local, declarative and builder (`qwen3:4b`) | Exit 0 on Bun in 9.6 s and 10.2 s. On Node with an empty `.env`, exit 0 in 38.9 s | Works | ok | quickstart.mdx:207-231 |
| Step 4 Node `npx tsx --env-file=.env src/agent.ts` with no `.env` (the Local tab says no key is needed) | `node: .env: not found`, exit 9 | A no-key Ollama reader on Node gets a working run. Only the comment "(.env must exist)" warns them | confuses (blocks for a reader who skips the comment) | quickstart.mdx:297-298, 58 |
| "To pin a specific model" blocks, titled `src/agent.ts`, with no import | Bun: `ReferenceError: createAgent is not defined`. tsc: `TS2304: Cannot find name 'createAgent'` / `'ReactiveAgents'` | Include the import line, since the title says this is the whole file | confuses | quickstart.mdx:254-279 |
| Step 5 `profile: "balanced"`, `.withProfile(HarnessProfile.balanced())`, `.compose(h => h.before("act", ...))` (needs key, build-only run) | Typechecks. Builds with only the missing-key warning | Works | ok | quickstart.mdx:317-370 |
| "Quickstart for agents" minimal agent (needs key) | Typechecks | ok | ok | quickstart.mdx:404-417 |
| Wrong-pattern table `.withProvider("google")` | tsc: `'"google"' is not assignable to parameter of type 'ProviderName'`. The claim is true | ok | ok | quickstart.mdx:423 |
| `npm create reactive-agent my-agent -- --template=minimal --provider=anthropic --yes` | Scaffolded 8 files. Next steps: `cp .env.example .env # then set ANTHROPIC_API_KEY`. `src/index.ts` calls `process.loadEnvFile()` | Works (template depth is dx-warden's audit) | ok | quickstart.mdx:391-395 |
| "The minimum viable agent is **3 lines**" | The smallest block is 7 lines of code (import, build, run, log) | "a few lines", or show the 3 | cosmetic | quickstart.mdx:33 |
| Agent URLs (`/llms.txt`, `/reference/builder-api.md`, both `/.well-known/*skills/index.json`) | All 200 with the right content types | ok | ok | quickstart.mdx:383-385 |

## 2. guides/your-first-agent.mdx

| Block or claim | Observed | Expected | Severity | Owning file:line |
|---|---|---|---|---|
| Every Anthropic block (front door, memory, reasoning, safety, Effect API, hooks; needs key) | All typecheck, including all 8 `defaultStrategy` values and all 12 hook phases with `before`/`after`/`on-error` | ok | ok | your-first-agent.mdx:34-276 |
| Same chain with Ollama swapped in (memory standard + reasoning + guardrails + cost + think hook) | `[think] turn 0, tokens so far: 1446`, `success: true` | The hook claim holds | ok | your-first-agent.mdx:262-277 |
| Effect API with Ollama swapped in | Exit 0, answer returned | ok | ok | your-first-agent.mdx:238-254 |
| `withTestScenario` test (`bun test`) | `1 pass, 0 fail` in 616 ms | ok | ok | your-first-agent.mdx:289-305 |
| `console.log(result.metadata); // { duration, cost, tokensUsed, stepsCount }` | Prints a large object: `totalTokens, inputTokens, outputTokens, strategyUsed, iterations, reasoningSteps` (including the model's full thinking text), `runLedger, extensions, entropyTrace, tracePath, ...`. One run printed about 240 lines | The comment shows four fields; either log those four or say the object is large | confuses | your-first-agent.mdx:194 (same pattern in README.md:72, local-models.mdx:311, local-agent-ollama.md:133, packages/reactive-agents/README.md:58) |
| "Read the fields in this order": `result.status`, then `goalAchieved` | A clean, verified run: `status` is `undefined`, `terminatedBy` `end_turn`, `goalAchieved` **`null`**, `receipt.verdict` `ungrounded`, `success` `true`, verifier `pass`. The page says `null` means "ambiguous ... treat as maybe" | Say what `status` is on success. Either a clean verified `end_turn` should not read as "maybe", or the page should say plain Q&A gives `null` | confuses (code or doc; the runtime owner decides) | your-first-agent.mdx:203-218 |
| "LLM provider (Anthropic, Claude Sonnet 4)" | The model is `claude-sonnet-4-6` | "Claude Sonnet 4.6" | cosmetic | your-first-agent.mdx:58 |
| Bare-builder throw asymmetry | Not exercised | n/a | not tested | your-first-agent.mdx:223-230 |

## 3. guides/local-models.mdx

| Block or claim | Observed | Expected | Severity | Owning file:line |
|---|---|---|---|---|
| "If you skip `.withContextProfile()`, the framework uses `"large"` tier defaults" | Code: `packages/reasoning/src/kernel/loop/runner.ts:194-197` picks `"local"` when the provider is `ollama` and no tier is set, otherwise `"mid"`. It never picks `"large"` | The claim is false. On Ollama the profile line is redundant, and the declarative "builder-only" caveats (lines 57-58, 180, 283) imply declarative users miss tuning they actually get | confuses | local-models.mdx:160 (also local-agent-ollama.md:112) |
| Quick Setup and timeout blocks, Builder tab | tsc: `TS2304: Cannot find name 'ReactiveAgents'` (no import, while the Declarative tab next to them has one) | Add the import | confuses | local-models.mdx:63-71, 80-85 |
| Full Example (`qwen3:14b`, run once, builder) | Exit 0, `success: true`, 32 s. Both `web-search` calls failed: `[warn] web-search-providers-exhausted [configHint:Optional API keys: TAVILY_API_KEY ...]`. The answer begins `Based on prior knowledge (note: web search tools were unavailable ...)`. No file was written. `verbosity: "normal"` printed 332 lines of dashboard | Say that `web-search` needs a key (Tavily, Brave or Serper), or use a keyless tool. Say that `verbosity: "normal"` prints a full dashboard | confuses | local-models.mdx:279, 296, 300 |
| Model table `phi-4:14b` | `https://ollama.com/library/phi-4` returns 404; `phi4` returns 200 | `phi4:14b` (`ollama pull phi-4:14b` fails) | confuses | local-models.mdx:125 |
| Out of memory fix: `ollama pull qwen3:14b-q4_K_M` "~60% less memory" | `ollama show qwen3:14b` gives `quantization Q4_K_M`. The default tag is already q4, so there is no saving | Suggest a smaller model, or drop the claim | confuses | local-models.mdx:252 (also local-agent-ollama.md:178) |
| Context column `qwen3:4b 32K`, `qwen3:14b 32K` | `ollama show`: qwen3:14b `context length 40960`; current qwen3:4b `262144` | Correct the values or drop the column | cosmetic | local-models.mdx:122-127 |
| "Without these, a 4B model is unusable for tool-calling agents" | Absolute and untested; no source is linked | Soften it or link the evidence (rule 1, truth first) | cosmetic | local-models.mdx:32 |
| "Disable dynamic sub-agents (`.withDynamicSubAgents()`)" | That method enables them. A reader may add it | "Don't call `.withDynamicSubAgents()`" | confuses | local-models.mdx:256 |
| Cost table "~$5-15/month" etc. | No source or usage basis | Date it and give the assumption, or drop it | cosmetic | local-models.mdx:260-265 |
| `numCtx` blocks, Ollama Cloud block (needs key) | Typecheck | ok | ok | local-models.mdx:93-101, 171-192 |

## 4. cookbook/local-agent-ollama.md

| Block or claim | Observed | Expected | Severity | Owning file:line |
|---|---|---|---|---|
| Step 1 install, Step 2 minimal agent (`qwen3:4b`) | Exit 0 in 2.7 s, two-sentence answer | ok | ok | local-agent-ollama.md:50-78 |
| Step 3 tools (`http-get`, `file-write`) | Exit 0 in 47 s: `The repository oven-sh/bun has **97,255 stars**...`; `stars.txt` = `97255` | ok | ok | local-agent-ollama.md:86-100 |
| Step 4 reads `notes.md`, which the page never creates | Exit 0, `success: true`, verifier `final-answer: 12 checks passed`. `summary.md` was **written with** `The file notes.md does not exist. Please verify the path or create the file before proceeding.` `rax diagnose cause latest`: `cause=none ... status=success ... Finished normally` | The page creates `notes.md` first (one `echo` line). With the file present it worked: exit 0, correct 3-point summary in 7 s | blocks (the reader gets a "successful" run whose deliverable is an error message) | local-agent-ollama.md:116-134 (Step 5 at 155-157 has the same gap) |
| Same Step 4 run, harness side | A missing required input produced `success: true`, `deliverable_decision=pass (verified)` and an output file containing only the error | The exit gate should not accept a deliverable that only reports the input missing. **Code blocker; not a docs fix.** | blocks (code) | packages/reasoning (terminal verify gate, `kernel/loop/terminate.ts`) / runtime; owner: reasoning or runtime warden |
| Step 4 "Without it the framework defaults to the verbose `"large"` tier" | False, see local-models row 1 | — | confuses | local-agent-ollama.md:112 |
| Step 5 frontier swap (needs key) | Typechecks | ok | ok | local-agent-ollama.md:142-159 |
| "built-in toolset (... crypto prices, git, and more)" | `crypto-price` exists (`packages/tools/src/skills/crypto-price.ts:142`). `git-cli` is a shell tool (`shell-command-rules.ts:23`), available only with `.withTools({ terminal: true })` | Say git needs `terminal: true`, or drop git | cosmetic | local-agent-ollama.md:84 |
| Quantized-build tip | Same false ~60% claim | — | confuses | local-agent-ollama.md:178 |
| "Bun ≥ 1.1.0 (or Node ≥ 22.5). This guide uses Bun." | The guide gives no Node run line; `bun run` only | Add the `npx tsx` line, or link the quickstart Node tab | cosmetic | local-agent-ollama.md:40, 77 |

## 5. README.md (root)

| Block or claim | Observed | Expected | Severity | Owning file:line |
|---|---|---|---|---|
| Quick Start on Node: `npm install reactive-agents` in a fresh directory, then the code block | npm writes a package.json with no `"type": "module"`. `npx tsx index.ts` fails: `ERROR: Top-level await is currently not supported with the "cjs" output format`, exit 1 | Add `npm pkg set type=module` (as the quickstart's npm tab does), plus a file name and a run command | **blocks** (Node readers) | README.md:54-73 |
| Quick Start install block | Contains both `bun add` and `npm install`; pasted whole, it runs both package managers | Split into two blocks or tabs | cosmetic | README.md:54-58 |
| Quick Start: no file name or run command | — | `bun run index.ts` / `npx tsx index.ts` | confuses | README.md:61-73 |
| Quick Start (needs key) | Typechecks. `result.metadata` prints the large object, see first-agent | — | confuses | README.md:72 |
| Tool-using agent on a local model (`defineTool`, `qwen3:4b`) | Exit 0 in 22.5 s: `Order 1042 is currently **shipped** and is expected to arrive on **Thursday**.` | ok | ok | README.md:81-102 |
| "Every run writes a trace, and `rax diagnose cause <runId>`" | True: `tracePath: ~/.reactive-agents/traces/<id>.jsonl`; `rax diagnose cause latest` printed a cause | ok | ok | README.md:30 |
| "add `.withReceiptSigning()`" | tsc: `TS2554: Expected 1 arguments, but got 0` (it needs `{ privateKeyJwk }`) | `.withReceiptSigning({ privateKeyJwk })` | cosmetic | README.md:29 (also packages/reactive-agents/README.md:20) |
| `.withCortex()`, `.withDurableRuns()` | Typecheck | ok | ok | README.md:31, 112 |
| Links (all) | 200, or confirmed with `npm view` | ok | ok | — |

## 6. packages/reactive-agents/README.md (npm page; file owned by runtime-warden, content by docs-warden)

| Block or claim | Observed | Expected | Severity | Owning file:line |
|---|---|---|---|---|
| "`effect` is a dependency" | The published package.json has `peerDependencies = { effect: '^3.10.0' }`. The root README and the docs say "peer dependency" | "`effect` is a peer dependency" | confuses | packages/reactive-agents/README.md:61 |
| Quick start (needs key), local block, stream, hook, `agentFn`/`pipe`/`parallel` | All typecheck | ok | ok | :41-128 |
| Sub-path imports `reactive-agents/tools`, `reactive-agents/memory` | Run: `function 76 function` (ToolBuilder, memory exports, createRuntime) | ok | ok | :134 |
| Bundled package table | Matches the published `dependencies` (a2a ... observability, cli, observe, judgment) | ok | ok | :136-155 |
| npm `description` | `A TypeScript framework for building agents, built on a controllable, observable harness. The same code runs on every model tier ...` while both READMEs use "An open-source TypeScript framework ... runs reliably on local models and frontier APIs" | One pitch on every surface (rule 4) | cosmetic | packages/reactive-agents/package.json `description` |
| Lean install (`@reactive-agents/runtime` + 2) | Not run (would need another install) | — | not tested | :159 |

## Ranked top 10 fixes

1. **README Quick Start fails on Node** (blocks): add `npm pkg set type=module` (or `npm init -y && npm pkg set type=module`), a file name and run commands for Bun and Node. README.md:54-73.
2. **Cookbook Step 4 reads a `notes.md` that the page never creates** (blocks): add a line that creates it before the run. local-agent-ollama.md:116-134, 155. Separately, send the **false success** (missing input, error text written as the deliverable, `success: true`, verifier pass) to the reasoning or runtime warden as a code blocker.
   **Replay for P8 (false success):** published `reactive-agents@0.20.1`, Ollama `qwen3:4b`, Bun 1.3.10, the cookbook `local-agent-ollama` Step 4 code verbatim, run in an empty directory with **no `notes.md`**. Expected: failure, or a deliverable that says the input is missing and is not accepted. Observed: `success: true`, `final-answer: 12 checks passed`, `summary.md` holds the missing-file message, `rax diagnose cause latest` says `status=success`, "Finished normally". This is a nominated case: list it separately from the blind diagnose-accuracy set and never pool it into the headline number.
3. **False "skip the profile and you get the `large` tier" claim** (confuses): the code picks `local` for Ollama and `mid` otherwise (`runner.ts:194-197`). Fix local-models.mdx:160 and local-agent-ollama.md:112, and soften the "builder-only" caveats.
4. **Node + Ollama users hit `node: .env: not found`** (confuses or blocks): in the Local path tell readers to `touch .env`, or give a run line without `--env-file`. quickstart.mdx:297-298, 58.
5. **`console.log(result.metadata)` prints about 240 lines while the comment promises 4 fields** (confuses; first-run impression on five pages): log the four fields explicitly. your-first-agent.mdx:194, README.md:72, local-models.mdx:311, local-agent-ollama.md:133, npm README:58.
6. **Blocks that fail when copied as whole files** (confuses): add imports to the "pin a model" tabs (quickstart.mdx:254-279) and to the Builder tabs (local-models.mdx:63-71, 80-85).
7. **The scaffold path and the manual path are mixed in quickstart Steps 2-4** (confuses): the scaffold gives `src/index.ts`, Ollama by default and `bun start`, but the page says to replace a key placeholder, create `src/agent.ts` and run it. quickstart.mdx:137-143, 169, 292; fix the `rax init` alias line at :91.
8. **Bad Ollama advice** (confuses): `phi-4:14b` is not a valid tag (use `phi4:14b`); `qwen3:14b-q4_K_M` saves nothing because the default tag is already Q4_K_M; context values are stale. local-models.mdx:122-127, 252; local-agent-ollama.md:178.
9. **Full Example uses `web-search` with no key mentioned** (confuses): both searches fail, the run still reports success, and `verbosity: "normal"` prints a 330-line dashboard. Note the key, or use keyless tools. local-models.mdx:279, 296, 300. Also fix "Disable ... (`.withDynamicSubAgents()`)" at :256.
10. **Truth and trust items** (confuses): npm README says `effect` "is a dependency" when it is a peer dependency (:61). `goalAchieved: null` and `status: undefined` on a clean verified run, against the reading order in your-first-agent.mdx:203-218 (runtime owner decides code vs doc). `npm install` reports 29 vulnerabilities (17 high, e.g. `zod <4.6.6`); route to the release warden.

Cosmetic backlog: "3 lines" (quickstart.mdx:33); "Claude Sonnet 4" (your-first-agent.mdx:58); "4B unusable" absolute (local-models.mdx:32); unsourced cost table (:260-265); `.withReceiptSigning()` written with no argument (README.md:29, npm README:20); the git claim (local-agent-ollama.md:84); the missing-key message printed twice; the npm `description` differs from the pitch; the cookbook has no Node run line.
