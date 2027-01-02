---
title: The Process Model
type: explanation
mixed: true
description: >-
  Agents are processes: inspect a live run, pause and fork it from any
  checkpoint, and get a trust receipt, signed if you set a key, grading how the answer was
  produced.
sidebar:
  order: 22
topic: durable-runs
related:
  - guides/durable-execution
  - guides/durable-hitl
---

An agent run in Reactive Agents behaves like an OS process, not a fire-and-forget function call. Every durable run has an identity (`runId`), a live control plane (pause / resume / stop / inspect), an on-disk checkpoint history you can fork from, and a graded evidence trail — the trust receipt — attached to its result.

Runnable end-to-end demo: [`apps/examples/src/advanced/process-model-demo.ts`](https://github.com/tylerjrbuell/reactive-agents-ts/blob/main/apps/examples/src/advanced/process-model-demo.ts) (local Ollama, no API key).

## The process model

`agent.runStream()` returns a `RunHandle` — an async iterator of stream events that is also the run's control plane:

<!-- docs-skip-typecheck -->
```typescript
const agent = await ReactiveAgents.create()
  .withProvider("ollama").withModel("qwen3:4b")
  .withTools({ tools: [calculatorTool] })
  .withDurableRuns({ dir })   // checkpoints + fork/resume need this
  .build();

const handle = agent.runStream("Compute 137*89, add 4455, divide by 7 — use the calculator for every step.");

handle.status();   // "running" | "paused" | "stopped" | "terminated" | "completed"
handle.pause();    // freeze now: cuts an in-flight model call, waits for a running tool
handle.resume();   // continue from paused
handle.stop();     // graceful: synthesize, emit StreamCompleted
handle.terminate(); // hard kill: interrupt the run's fiber tree (in-flight sub-agents included)
handle.inspect();  // live kernel-state snapshot (below)
```

### `inspect()` — live kernel-state introspection

`handle.inspect()` projects the most recent iteration-boundary checkpoint into a small, stable shape — while the run is still going:

<!-- docs-skip-typecheck -->
```typescript
const snap = handle.inspect();
// {
//   status: "running",
//   iteration: 2,
//   stepsCount: 6,
//   messagesCount: 5,
//   lastThought: "The product is 12193, now I need to add 4455…",  // ≤500 chars
//   pendingToolCalls: ["calculator"],
//   capturedAt: 1751712000000,
// }
```

It returns `undefined` before the first iteration boundary: the kernel notes a checkpoint at every iteration boundary. Every run goes through the kernel, so `inspect()` works with or without `.withReasoning()`. It never throws, and a run that never calls `inspect()` pays zero serialization cost: the snapshot is a lazy thunk, only invoked when you ask.

### `fork()` — counterfactual restart from a checkpoint

`agent.fork(runId, opts?)` starts a **brand-new run** seeded from any checkpoint of a prior durable run:

```typescript
const result = await agent.fork(runId, { at: 1 });     // restart from iteration ≤ 1
// result is a normal AgentResult (fork mirrors resume, not runStream)

const runs = await agent.listRuns();
// the fork row: runId "<src>-fork-3f2a", forkedFrom: "<src>", forkedAtIteration: 1
```

Options: `at` (checkpoint iteration, defaults to the latest), `task` (override the re-run input), `model` (override the model for this run only).

A fork is a new run. Its tokens, cost and budgets count only its own model calls after the fork point, not the origin's spend before it. It gets the forking agent's `maxIterations` past the fork point, even when that cap is below the iteration it forked at. A finished run can be forked from any iteration because completed runs keep every checkpoint by default; with `retention.compactCheckpoints: true` it forks only from its final checkpoint (see [Retention](/guides/durable-execution/#retention)).

**Honest scoping — this is a counterfactual restart, not time-travel.** The forked run replays *nothing*: it restores the recorded kernel state at the fork point and then continues with **live, fresh LLM calls** against the current provider. Same state, new future. Fork requires `.withDurableRuns()` (`.withReasoning()` is not needed); v1 forks under the same agent instance (same tools and system prompt). Two known caveats:

- A run currently paused awaiting approval/interaction may not have flushed its latest checkpoint — forking it can see a stale or absent checkpoint row.
- The `model` override has no effect when `.withModelRouting()` is enabled (the routing phase recomputes the model independently — known v1 gap). Don't combine them.

## The trust receipt

Every terminal result carries `result.receipt` — **graded evidence about HOW the answer was produced, not a truth certificate**. It grades the run's evidence trail (did the answer come from tool observations, or from the model's own head?), never the factual correctness of the output.

```typescript
const result = await agent.run("Compute 137*89 with the calculator.");
result.receipt;
// {
//   verdict: "partially-grounded",   // a tool ran, but nothing checked the result
//   method: "heuristic",
//   confidence: 0.6,
//   toolsUsed: ["calculator"],
//   toolCallStats: { ok: 1, failed: 0 },
//   terminatedBy: "final_answer",
//   modelId: "qwen3:4b",
//   computedAt: 1751712000000,
// }
```

It is computed from in-memory run data at result assembly — present even with tracing disabled — and attached on both the promise path (`result.receipt`) and the streaming path (`StreamCompleted.receipt`, plus a `TrustEvent` before it; `AgentStream.collect()` carries it through). Paused runs (awaiting approval/interaction) get **no** receipt: receipts belong to terminal results only.

### Check verdict (`receipt.checkVerdict`)

When the run has something deterministic to check (a verify command or test command and its exit code, a file it had to write, a required tool, a task contract), the receipt also carries `checkVerdict` and `checkResult`:

- `verified`: strong checks ran, all passed, and they cover every contract claim.
- `failed`: a strong check failed.
- `unverified`: no strong check applies, or some claim is not covered.

`verdict` below grades where the answer's evidence came from, and it reaches `tool-grounded` only when this check is `verified`. Neither one certifies that the answer is correct.

### Deliverable truth (`receipt.deliverables[]`)

When the run's compiled contract declared at least one concrete deliverable (a file to write, an answer section, a structured object), the receipt carries a `deliverables[]` array naming each one as produced or missing:

```typescript
result.receipt?.deliverables;
// [
//   { spec: "produce the file ./report.md",  produced: true  },
//   { spec: "produce the file ./summary.md", produced: false },  // never landed
// ]
```

Each entry is `{ spec: string; produced: boolean }`. `produced: false` names a **missing** output — so a partial multi-file run reports exactly which deliverables never landed instead of claiming success. The check runs against the run's append-only evidence ledger (which records artifacts written by the built-in file-write tool as well as by code-execute / shell / MCP tools, each with a content digest). The field is **absent** for pure Q&A runs that declared no deliverable, keeping those receipts byte-identical to before. Declare deliverables explicitly with [`.withContract()`](/reference/builder-api/); the harness also infers them from task phrasing that names files or outputs.

### Verdicts

Deterministic rules, evaluated in order — first match wins:

| Verdict | Rule | Confidence |
| --- | --- | --- |
| `abstained` | the run ended by declining (`terminatedBy: "abstained"`) — wins over everything | 0.95 |
| `failed` | the run did not succeed | 0.95 |
| `partially-grounded` | a declared deliverable was not produced, even if the run claimed completion | 0.6 |
| `partially-grounded` | the terminal verifier's verdict on the answer is `reject` or `escalate` | 0.6 |
| `partially-grounded` | a tool call failed, the same tool never succeeded on the same target, and the run did not explicitly claim completion (`goalAchieved` is not `true`) | 0.6 |
| `tool-grounded` | `checkVerdict` is `verified`, a tool call returned content, and `goalAchieved` is not `false` | 0.9 |
| `partially-grounded` | any other run with substantive tool calls | 0.6 |
| `ungrounded` | zero substantive tool calls — the model answered from itself. Fine for pure-knowledge tasks, and now *visible* | 0.6 |

`partially-grounded` has several rows because its causes are checked at different points in the order.

`confidence` is confidence in the **verdict itself**, not in the answer.

**The verdict grades the run's evidence, not each statement in the answer.** If the only tool call returns nothing, the run is `partially-grounded` whether the model invents a result or honestly says that the tool returned nothing. Read `partially-grounded` as "check this run", not as "this answer is wrong".

Two honest footnotes:

- **"Substantive" tool calls** exclude the kernel's own meta/termination/memory-retrieval tools (`final-answer`, `recall`, `checkpoint`, `abstain`, …). Every kernel run terminates through `final-answer` — if it counted, `ungrounded` would be unreachable and the receipt would be meaningless. Only real work counts as grounding evidence.
- **`toolCallStats.ok` means executor-level success** — the tool ran without erroring. It does not grade the semantic quality of what the tool returned. A successful call that returned nothing still counts in `ok` and in `toolsUsed`, so `ok > 0` alone does not mean the answer has evidence: read `verdict` for that. "Nothing" means blank text with no media; `null`, `[]`, `{}` and "no matches" are content.

### Signing (optional, Ed25519)

Configure a key and every receipt is signed:

```typescript
import { generateReceiptKeyPair, verifyReceipt } from "reactive-agents";

const { privateKeyJwk } = await generateReceiptKeyPair();

const agent = await ReactiveAgents.create()
  /* … */
  .withReceiptSigning({ privateKeyJwk })   // or env: RA_RECEIPT_KEY (JWK JSON)
  .build();

const result = await agent.run("…");
await verifyReceipt(result.receipt!);      // true — public key is embedded in the signature
```

The signature certifies **provenance**: *this receipt, for this run, untampered* — the receipt bytes were produced by the holder of the embedded key and haven't been altered since. It never certifies that the answer is correct, and it doesn't change what `verdict` means. Unsigned is the default (zero overhead).

## The evidence ledger

The receipt, the deliverable check, the [exit gate](/concepts/how-it-fits/#exit-gate), and the `rax diagnose replay` view are all **projections of one substrate**: the run's append-only evidence ledger. It is the second stage of the [harness decision pipeline](/concepts/architecture/#how-the-harness-decides) (`Contract → Ledger → Assessment → Control → Effects → Context assembly`) and the single source of run history — populated on every run (every run goes through the kernel, with or without `.withReasoning()`), no opt-in required.

Each entry is a typed, plain-data **fact** with a dense, monotonic, append-assigned `seq` (its stable address) and the `iteration` it was recorded at. The ledger belongs to one run. The main kinds:

| Kind | Records |
| --- | --- |
| `tool-invocation` / `tool-result` | a tool call issued / returned (with executor-level success) |
| `artifact` | a file/output written — path **plus a content digest** (by the built-in file-write tool and by code-execute / shell / MCP tools) |
| `requirement` | a contract requirement surfaced for the run |
| `claim` | an evidence claim the model asserted |
| `verdict` | a verifier verdict (grounding, post-conditions, …) |
| `harness-signal` | a control-plane signal, e.g. a mid-run harness recompile |
| `compaction-marker` | a re-projection of history (see below) |
| `checklist-item`, `plan-finding` | a todo row; a finding from a plan step |
| `result-truncated`, `observation-spillover` | a tool result cut to fit; a result written to disk |
| `skill-activated`, `user-steering` | a skill turned on; text the user sent mid-run |
| `approval-judged`, `model-escalation` | an approval decision; a move to a stronger model |
| `grant-created`, `grant-matched`, `grant-expired`, `grant-revoked` | the life of a [trust grant](/reference/cli/policy-and-trust/) |

**Append-only, never mutated.** Appending returns a *new* ledger; prior entries keep their identity and their `seq`. This is what makes downstream reads pure functions of the ledger — and therefore replayable.

**Honest compaction.** When old history is compacted, it is **re-projected, not rewritten**: compaction is recorded as a new `compaction-marker` entry rather than editing or deleting the facts it summarizes. History is never silently altered.

**Crash-resume.** The ledger lives on the kernel state as a plain readonly array of plain-data entries, so the durable kernel codec round-trips it automatically — a run resumed with [`.withDurableRuns()`](/guides/durable-execution/) restores its full evidence trail, not just its message thread.

## Run assessment

Between the ledger and the loop's control decisions sits **run assessment** — one *pure function*, recomputed each iteration, that answers *where does this run stand?* from `contract × ledger × budget`. It is the perception stage of the harness decision pipeline. It never mutates state, never appends to the ledger, and never reads loop-control state beyond its three inputs.

The result is cached on the kernel state and emitted every iteration as an `AssessmentEmitted` event (on the EventBus, and in the trace `rax diagnose replay` reads). It carries:

| Field | Meaning |
| --- | --- |
| `phase` | run phase — `orient` / `gather` / `execute` / `synthesize` / `verify` |
| `pace.band` | budget-vs-work pace — `green` / `economize` / `triage` / `terminal` |
| `pace.burnRatio` | fraction of the token/cost/iteration budget consumed |
| `evidenceDelta` | how much **new** evidence this iteration produced (dedup-aware — reuses the same normalized-args notion of "seen" the gather dedup index uses) |
| `requirements` | contract requirements partitioned into satisfied / outstanding / blocked |
| `deliverables` | declared deliverables partitioned into produced / missing (the same data the receipt's `deliverables[]` reports) |
| `health` | windowed run-health signals (repeated failures, stalls) |

Assessment is **default-on**: it runs on every kernel run that compiled a contract (all of them). What is opt-in is the *reaction* to it — [`.withLongHorizon()`](/reference/builder-api/) turns the pace band into budget-aware actions, and [`.withAdaptiveHarness()`](/reference/builder-api/) recompiles the harness plan from the assessment on a cadence (deepen scaffolding when the run struggles, lean when it flows). Both only *read* the assessment; the assessment itself is always computed and always traced. `.withAdaptiveHarness()` remains experimental — in a cross-tier ablation (runs with and without it on several model tiers) the result was inconclusive, so it is not default-on.

## CLI: `rax ps` and `rax attach`

Durable runs live in `~/.reactive-agents/<agentId>/runs.db`, under `$REACTIVE_AGENTS_RUNS_DIR/<agentId>/runs.db` when that variable is set, or in the `.withDurableRuns({ dir })` you configured. The CLI reads the same substrate, and `rax ps` and `rax attach` scan both default bases:

```bash
rax ps                 # active (non-terminal) runs across ~/.reactive-agents/*/runs.db and $REACTIVE_AGENTS_RUNS_DIR/*/runs.db
rax ps --all           # include completed / failed
rax ps --db ./runs.db  # scan one specific RunStore db
```

```text
Runs
  RUN ID           STATUS               AGENT            TASK
  2he5bx8bquo6k-fork-acc1 completed     process-model-demo Compute 137*89… [FORKED-FROM 2he5bx8bquo6k@1]
  2he5bx8bquo6k    completed            process-model-demo Compute 137*89…
```

`rax attach <runId>` tails a run's status and checkpoint iteration (1s poll) until it reaches a terminal status — Ctrl-C detaches without stopping the run:

```text
Attaching to 2he5bx8bquo6k
  status: running
  iteration: 1
  iteration: 2
  iteration: 3
  status: completed
```

## Exact replay

Recorded runs (JSONL traces with `llm-exchange` events) can be re-executed with **zero LLM tokens** via `makeReplayLLMLayer` from `@reactive-agents/replay`:

```typescript
import { loadRecordedRun, makeReplayLLMLayer } from "@reactive-agents/replay";

const run = await loadRecordedRun("r-abc123");           // resolves ~/.reactive-agents/traces/r-abc123.jsonl
const llmLayer = makeReplayLLMLayer(run.llmTable);        // dispenses recorded LLM responses
// provide llmLayer in place of the live provider — the whole run re-executes
// from the recording: same thoughts, same tool calls, zero tokens.
```

**Honest scoping — this is exact-replay only, not general deterministic re-execution.** Responses are keyed on a hash of the exact recorded request (system prompt + messages). Any change that alters the rendered prompt — a model swap, a prompt-template edit, a tool-schema change — produces a different key and **misses loudly** (the run dies with a descriptive error) rather than silently falling back to a live call. Unchanged prompts and config replay for free; anything else needs a re-recording. Tool-result replay (the `replay()` API with frozen tool tables and diffing) is documented separately in [Snapshot & Replay](/features/snapshot-replay/).

## Putting it together

The 90-second arc, from the demo script:

1. `runStream()` a multi-step tool task on a durable agent.
2. Call `handle.inspect()` while it runs — watch `iteration`/`stepsCount` advance.
3. On `StreamCompleted`, read `receipt` — the evidence verdict, with the actual tool names.
4. `agent.fork(runId, { at: 1 })` — a second, live run continues from iteration 1's state.
5. `agent.listRuns()` / `rax ps --all` — the fork row carries `forkedFrom` lineage.

```bash
bun apps/examples/src/advanced/process-model-demo.ts
```

## What's Next

- [Snapshot & Replay](/features/snapshot-replay/) — the zero-token exact-replay mechanism behind `rax diagnose replay`
- [Debrief & Chat](/features/debrief-chat/) — the richer post-run explanation layered on top of the receipt
- [Durable Human-in-the-Loop](/guides/durable-hitl/) — approval gates built on the same durable checkpoint rail
