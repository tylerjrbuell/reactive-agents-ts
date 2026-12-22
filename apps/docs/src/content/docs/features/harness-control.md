---
title: Harness Control Surface
type: how-to
mixed: true
description: >-
  Typed, per-agent configuration for the harness mechanisms that decide how
  much the harness spends per iteration and how much it hides from the model.
sidebar:
  order: 23
topic: reasoning
related:
  - features/harness-control-flow
  - reference/harness-tags
  - reference/compose-api
---

The [harness](/concepts/how-it-fits/#harness) is everything that governs the
model's work inside a run: strategy, kernel, context, tool surface, guards and
gates, Reactive Intelligence and verification. `.withHarness({...})` is the
typed control surface for its mechanisms — tool disclosure, discovery, the tool index, verbose rules, stable
tool surface, context budgets, thought continuity, observe symmetry, rationale
audit, and the Tree-of-Thought explore budget. Before this surface existed,
every one of these mechanisms was reachable only through a process-global
`RA_*` environment variable read at its call site, so two agents in one
process could not differ and no sub-agent inherited anything from its parent.

:::note[Two unrelated `.withHarness()` overloads]
`.withHarness()` is overloaded on argument shape, and the two overloads do
**completely different things**:

- `.withHarness(config: HarnessConfig)` — **this page.** Pass a plain data
  object to configure the mechanism switches described below.
- `.withHarness(fn: (harness: Harness) => void)` — the **pipeline/tool
  composition** API, aliased by `.compose()`. Pass a callback that registers
  hooks, tools, or killswitches against the agent's `Harness` pipeline. It has
  nothing to do with the mechanism switches on this page.

They are distinguished at the call site by argument shape (function vs. plain
object) and never collide in practice — no `HarnessConfig` field is itself
callable. If you're looking for `.compose()`-style pipeline composition, see
[Harness Control Flow](/features/harness-control-flow/) instead.
:::

## Precedence: three layers

Resolution happens **once per run**, at the runtime boundary, and is threaded
through `RunEnvelope.harness` → `KernelInput.harness` to every consuming call
site. Sub-agents inherit the resolved harness automatically — it rides the
existing `parentReasoningOptions` passthrough, no separate mechanism needed.

1. **Explicit config** — `.withHarness({...})` on the builder. Typed,
   per-agent, wins over everything.
2. **Environment variable** — the matching `RA_*` variable (see
   `harness-flags.ts`). Process-global, used only where the config layer
   didn't decide.
3. **Built-in default** — what the framework does with nothing set (the
   Default column below).

```ts
// Small-model profile: show everything, no discovery round trips:
agent.withHarness({
  lazyDisclosure: false,
  toolDiscovery: false,
  verboseRules: true,
})
```

## Fields

| Field | Type | Default | Env fallback |
| --- | --- | --- | --- |
| `lazyDisclosure` | `boolean` | `true` | `RA_LAZY_TOOLS` (`=0` to disable) |
| `toolDiscovery` | `boolean` | `false` (on only under disclosure `"discover"`) | `RA_TOOL_DISCOVERY` |
| `toolIndex` | `boolean` | `true` (the allocator and its tool index, disclosure `"auto"`) | `RA_TOOL_INDEX` (`=1` on, any other value off) |
| `toolIndexMaxEntries` | `number` (unset = every indexed tool gets a line) | unset | `RA_TOOL_INDEX_MAX_ENTRIES` |
| `toolSchemaBudget` | `number` (tokens for the `tools` array per iteration; values under 500 clamp to 500) | unset = `contextProfile.toolSchemaBudget`, else `4000` | none; `.withTools({ schemaBudget })` sets it |
| `verboseRules` | `boolean` | `false` | `RA_VERBOSE_RULES` |
| `recencyBudgetChars` | `number` (unset = derived from window) | unset | `RA_RECENCY_BUDGET_CHARS` |
| `toolResultBudgetChars` | `number` (unset = tier table decides) | unset | `RA_TOOL_RESULT_BUDGET_CHARS` |
| `auditRationale` | `boolean` | `false` | `RA_RATIONALE_AUDIT` |
| `treeOfThoughtExploreBudgetMs` | `number` | `120000` | `RA_TOT_EXPLORE_BUDGET_MS` |
| `assemblyDebug` | `boolean` | `false` | `RA_ASSEMBLY_DEBUG` |
| `promptDumpPathPrefix` | `string` (unset = disabled) | unset | `RA_PROMPT_DUMP` |
| `numCtxPolicy` | `"fixed" \| "demand"` | `"fixed"` | none — config-only, no `RA_*` flag |
| `actOrAnswer` | `boolean \| "proactive" \| "auto" \| "adaptive"` | `false` | `RA_ACT_OR_ANSWER` (`=1`, `=proactive`, `=auto` or `=adaptive`) |
| `inputCoverage` | `boolean` | `false` | `RA_INPUT_COVERAGE` (`=1`) |
| `writeCoverage` | `boolean` | `false` | `RA_WRITE_COVERAGE` (`=1`) |
| `actionGrounding` | `boolean` | `false` | `RA_ACTION_GROUNDING` (`=1`); see [Action grounding and verify command](#action-grounding-and-verify-command) |
| `verifyCommand` | `string` (unset = none) | unset | `RA_VERIFY_COMMAND` |
| `parallelToolHint` | `boolean \| "always"` | `true` (calibration-gated) | `RA_PARALLEL_TOOL_HINT` (`=0` to disable, `=always` to force) |
| `budgetAnswerTurn` | `boolean` | `true` | `RA_BUDGET_ANSWER_TURN` (`=0` to disable) |
| `leanFinalTurn` | `boolean` | `false` | `RA_LEAN_FINAL_TURN` (`=1`); final call: no tools, thinking off |
| `resourceMeter` | `boolean` | `false` (opt-in, experimental) | `RA_RESOURCE_METER` (`=1`); see [Resource meter](#resource-meter) |
| `observationMasking` | `boolean \| {enabled, keepRecentToolResults=4, minCharsToMask=400}` | `false` (opt-in, experimental) | none; older large tool results become a pointer, no model calls |
| `finalTurnThinking` | `"adaptive" \| "off"` | `"adaptive"` (since 0.20) | `RA_FINAL_TURN_THINKING` (`=off` or `=0` to disable) |
| `inputPrefetch` | `boolean` | `true` (since 0.20) | `RA_INPUT_PREFETCH` (`=0` or `=off` to disable) |
| `fullToolSchemaFill` | `false \| "adaptive"` | `false` (opt-in, 0.20.1) | `RA_FULL_TOOL_SCHEMA_FILL` (`=adaptive` or `=1` to enable) |
| `recallFromStart` | `boolean` | `false` | `RA_RECALL_FROM_START` (`=1`) |
| `planBudget` | `boolean` | `false` | `RA_PLAN_BUDGET` (`=1`); see [Plan then execute](/guides/plan-then-execute/) |
| `autoTick` | `boolean` | `true` | `RA_AUTO_TICK` (`=0` to disable) |
| `bookkeepingRefund` | `boolean` | `true` | `RA_BOOKKEEPING_REFUND` (`=0` to disable) |
| `repetitionBackstop` | `{ maxCalls?, iterationFraction? }` | `{ iterationFraction: 0.75 }` | none — config-only |
| `disabledGuards` | `string[]` (guard ids from `GUARD_IDS`) | `[]` (every guard on) | none — config-only; for measurement and ablation, see [Disabling a guard](#disabling-a-guard-for-measurement) |

`budgetAnswerTurn` is on by default since v0.19.0. When a run holds tool
evidence and only the answer is missing, the last think call its iteration
budget allows ships with no tools, so the model writes its answer instead of a
tool call nobody would answer. The harness never writes the answer, and a run
with no evidence still fails. A stop (such as the RI controller's early stop)
that would end such a run without an answer also gets this one answer iteration.

### On by default since 0.20: final-turn thinking and input prefetch

Both switches went on by default in 0.20 after the same tasks were run with and
without them on four local Ollama models of different sizes (an ablation): no
model lost a task it solved without them, and on every model where a switch
fired, solved tasks took fewer model calls.

`finalTurnThinking: "adaptive"` saves model time on the answer-only final
iteration: on an Ollama model that runs a thinking mode, once the run's declared
tool work is done and every input it names has been read, that one call is
requested with thinking off. Unlike `leanFinalTurn`, the call keeps its tools
and its output budget, so a model that still needs a tool can call it; if the
reply is not the final answer, the next call thinks again. Other providers,
models without a thinking mode and runs where the rule does not hold are
untouched. Turn it off with `.withHarness({ finalTurnThinking: "off" })` or
`RA_FINAL_TURN_THINKING=off`.

`inputPrefetch: true` saves the model calls that would only read the task's
input files: before the first model call, the harness reads each input file the
task names, as if the model had called `file-read`. The reads run through the
same tool execution path as the model's own calls (tool policy, approval,
traces), and the model sees ordinary tool results. A file qualifies only when it
exists inside the run's file roots, is not a file the task writes, fits a size
budget scaled to the context window, and the run's own `file-read` may read it
without approval. When any named input does not qualify, none is read. Turn it
off with `.withHarness({ inputPrefetch: false })` or `RA_INPUT_PREFETCH=0`.

`actOrAnswer: "adaptive"` and `recallFromStart` went through the same
measurement and stay opt-in. `actOrAnswer: "adaptive"` is the retry described
below, standing down where forcing a call measured harm: when the stalled reply
already is the content of a write the run owes, or declines after a tool result
said the input is not found. `recallFromStart: true` lists `recall` from the
first call, for models whose calibration keeps it on the tool list once a tool
has run, so the tool list stays the same across calls and the provider can
reuse its prompt cache.

`autoTick` closes the model's open to-do rows that a successful tool call
evidences (by the row's tool hint), and `bookkeepingRefund` stops a round that
only updated the to-do list, or whose calls were all refused as duplicates,
from spending an iteration (bounded). Rows with no evidence stay open and are
listed as `unresolved` on `result.metadata.extensions.checklist`.

`repetitionBackstop` caps how many times one tool may run with new arguments
while its results still add information: `ceil(maxIterations * iterationFraction)`
iterations' worth of calls, or a plain `maxCalls` count, which wins.

What the repetition guard counts:

- A call that failed does not count. Failed calls are left out of the
  "already called N times" ceiling and out of the no-new-information streak, so a
  model that is correcting its arguments after errors keeps going instead of
  being pushed toward a final answer.
- An identical call (the same tool with the same arguments) that has failed
  twice is still refused. The refusal says the call failed, quotes the start of
  its error and tells the model to change the arguments.
- A refusal for a call with a target (a file path, URL, id or command) names
  that target, how many of the tool's calls hit it and the step where these exact
  arguments already ran, and says a call on a target the tool has not used yet
  still runs. A call with no target keeps the shorter wording. The refusal's
  `guard-fired` event carries the count rule's inputs in its metadata
  (`priorCalls`, `threshold`, `backstop`, `noNewInformation`, and `target`,
  `targetCalls`, `identicalStep` when they apply).

### Resource meter

Opt-in and experimental. Each iteration's request ends with one
harness-written line of at most 25 tokens, such as
`Meter: ctx 42%, 3/10 iters left, 12k tok left, 40s left, cache hit`. Tokens
left needs `.withBudget({ tokenLimit })` and time left needs `.withTimeout(ms)`.
The line goes in the message tail, never in the system prompt. Fields and the
hook that replaces or drops it: [`prompt.meter`](/reference/harness-tags/#promptmeter).

### Thin profile

The thin harness profile, `thinHarness()`, is an experimental frontier-class
`HarnessConfig` preset. It turns off these default-on switches:
`budgetAnswerTurn`, `parallelToolHint`, `inputPrefetch`, `autoTick`,
`bookkeepingRefund`, `planToolCatalog` and `finalTurnThinking` (`"off"`). It
turns nothing on; `HarnessProfile.lean()` covers capability layers:

```ts
import { HarnessProfile, thinHarness } from "reactive-agents";

agent
  .withProfile(HarnessProfile.lean())                      // capability layers off
  .withHarness({ ...thinHarness(), resourceMeter: true }); // scaffolding off, meter on
```

### Disabling a guard for measurement

`disabledGuards` switches off named guards and harness mechanisms, so you can
measure what one of them does: run the same tasks with and without it and
compare (an ablation), or replay a forked run without it. It is not a production
setting; every guard stays on by default. Each id switches off only its own
mechanism.

<!-- docs-skip-typecheck -->
```typescript
.withHarness({ disabledGuards: ["repetition_guard"] })
```

Each guard is named by the id it reports in its `guard-fired` event.
`GUARD_IDS` (exported from `@reactive-agents/reasoning`) lists them. First come
the act-time tool-call guards, in the order the kernel runs them:
`write_before_read_guard`, `blocked_guard`, `available_tool_guard`,
`duplicate_guard`, `side_effect_guard`, `repetition_guard`. A disabled
tool-call guard never refuses a call; the others run in their usual order.
`meta_tool_dedup_guard` and `unconsumed_evidence_guard` were removed in 0.20
because they could never fire; a configured id for either is ignored, not an
error (the exit gate still shows unread stored evidence before it accepts an
answer).

The other ids:

- `loop_guidance`: the loop warning sent to the model when a loop is detected.
  Off, the loop is still counted, so the run stops exactly when it would have;
  only the warning line is not sent.
- `grounding_redirect`: the exit gate's one-shot redirect of an answer that no
  successful tool call grounds. Off, that check has no opinion and the rest of
  the exit decision runs unchanged.
- `unverified_execution_claim`: the exit gate's check of an answer that claims
  an execution outcome no tool result shows. Off, only that outcome check is
  skipped; claimed completed actions are still checked.
- `act-or-answer`: the forced tool-call retry described below. Off, it acts as
  `actOrAnswer: false` whatever its mode.
- `final_turn_thinking`: final-turn thinking, which requests the answer-only
  final iteration with thinking off (see above). Off, it acts as
  `finalTurnThinking: "off"` whatever its mode.

The tool policy gate (allowed and forbidden tools) is not a guard and stays on.
An id that names no guard is ignored, not an error. `run-started.config` records
the guards a run switched off as `mechanisms.disabledGuards` and the unknown ids
as `mechanisms.ignoredGuardIds` (both `[]` by default).

`actOrAnswer: true` handles an iteration where the model replies without calling a
tool while tool work is still outstanding (a required tool not yet called, a
delivery condition only a tool can meet, or a plan step's declared tool). The
harness asks once more in the same iteration with `toolChoice: "required"`; a tool
call it gets back runs as that iteration's call.

`actOrAnswer: "proactive"` skips the wasted request: when tool work is
outstanding, the first request of the iteration already requires a tool call
(`final-answer` stays available, so the model can still finish). It is not
applied right after a failed tool call, so the model can change approach, and
not on Anthropic models with thinking, where forcing a call switches thinking
off. The retry above stays as its fallback.

`actOrAnswer: "auto"` picks the mode per model once, at run start: the
model's learned `calibration.actOrAnswer` (`"proactive"`, `"retry"` or `"off"`)
when the run has one, else the retry mode on Ollama (local tokens are free and
it only fires on a stall) and off on every other provider. `run-started.config`
records the resolved mode as `mechanisms.actOrAnswer` and where it came from as
`mechanisms.actOrAnswerSource` (`"explicit"`, `"calibration"` or `"default"`).
Each run's stall and forced-call counts feed the local observations
calibration learns from (and the community telemetry report, when enabled).

All modes need native function calling. Experimental and off by default; any
default change goes through an ablation measurement (the same tasks run with
and without the switch, and the results compared).

`inputCoverage: true` adds one completion requirement per input the task
lists (a file path or URL it names that is not a deliverable): the run may not
finish until each listed input has been read, so reading one listed file no
longer counts as reading them all. `run-started.config` records it as
`mechanisms.inputCoverage`. Opt-in and off by default pending an ablation
measurement.

`writeCoverage: true` is the write-side counterpart. When the task asks for an
in-place edit ("fix the bugs in `src/a.ts` and `src/b.ts`", "edit each",
"in place"), each file it lists that already exists at run start and is not a
test file (`tests/`, `*.test.*`, `*.spec.*`) becomes its own completion
requirement, met only by a successful write of that path. One write no longer
counts as fixing every target: the exit gate lists each unwritten target, and
`actOrAnswer` counts it as outstanding tool work. URLs and paths the task asks
you to create are never targets. Neither switch applies in a plan posture, in a
plan step's kernel, or when the run's tools are only harness meta-tools.
`run-started.config` records it as `mechanisms.writeCoverage`. Opt-in and off
by default pending an ablation measurement.

### Action grounding and verify command

Two opt-in switches for agents that change things (edit files, run
commands). Without them, a run whose task asks for a change can still end
`success` when the model only described the change, or claimed it after every
write failed. Both are off by default and unmeasured: an ablation decides any
default change, and no result improvement is claimed yet.

```ts
import { ReactiveAgents } from "reactive-agents";

const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withTools({
    builtins: ["file-read", "file-write", "file-edit", "list-directory"],
    terminal: { additionalCommands: ["bun"] }, // verifyCommand runs through shell-execute
    workspace: "/home/me/project",
  })
  .withHarness({ actionGrounding: true, verifyCommand: "bun test" })
  .build();

const result = await agent.run("Fix the failing date test in src/date.ts");
if (!result.success) console.log(result.error); // names why the run failed
```

**`actionGrounding: true`** (`RA_ACTION_GROUNDING=1`) fails a run in two cases:

- The current turn asks for a change and the run made no successful action
  call. A change request is an imperative verb that opens a clause. "Fix",
  "rename", "update", "delete" and similar verbs count on their own. "Add",
  "write", "create" and similar verbs count only when the same sentence names a
  file path ("add f() to src/a.ts"). "Do not change the tests" and "how do I
  fix this?" do not count.
- The answer claims a completed change ("I've fixed", "was successfully
  added"), the run attempted action calls, and none of them succeeded.

An action call is any successful tool call except harness meta-tools and
these read-only tools: `file-read`, `list-directory`, `grep`, `web-search` and
`http-get`. Custom tools and `shell-execute` count as actions, because the
harness cannot see what they changed. A refused call counts as attempted, not
succeeded. The verdict is computed from the run's tool ledger, with no LLM
call. A failed run ends with empty output and the reason on `result.error`.
The rule is skipped when the run offers no domain tools.

Known false positive: a task that only wants a text answer but opens with a
change verb ("Fix the grammar in this sentence: ...") fails when file or other
action tools are on and the model answers in text without calling one.

**`verifyCommand`** (`RA_VERIFY_COMMAND`, for example `"bun test"`) runs after
a run that made at least one successful action call. The [exit gate](/concepts/how-it-fits/#exit-gate) runs the
command through the registered `shell-execute` tool, with the same allowlist,
sandbox and working directory as the model's own calls. A non-zero exit fails
the run, and the end of the command's output becomes the reason on
`result.error`. It works with or without `actionGrounding`.

The command needs the shell: `.withTools({ terminal: true })` or a `terminal`
config, and an allowlist that permits the program. `bun`, `node`, `npm` and
`python` are opt-in commands, so name them in `terminal.additionalCommands`
(see [Built-in tools](/guides/tools/built-in-tools/)). When the command cannot
run (no shell tool, refused, approval missing), the gate records a warning and
leaves the outcome unchanged.

Each judged run writes one `action_grounding` guard-fired record, and the
terminal outcome's authority is `action-grounding` when the gate decides.
`run-started.config` records whether each switch was on; the verify command's
text is not recorded in traces. In an agent config, set both under
`reasoning.harness`.

`parallelToolHint` is on by default. It adds one sentence to the system
prompt asking the model to make independent tool calls together in one reply;
the kernel already runs every call of a reply before the next iteration. By
default (`true`) the sentence is added only for models whose calibration rates
parallel tool calls `reliable`. `"always"` adds it for any model.
`.withHarness({ parallelToolHint: false })` or `RA_PARALLEL_TOOL_HINT=0` turns
it off. The default mid, large and frontier system prompts already end with
this sentence, so in practice it changes the local tier and custom system
prompts; it is never added twice. It is not added with text-parse tool
calling, on an iteration without tools, under plan posture, or when parallel tool
calls are turned off. Each iteration it renders records a `harness-signal-injected`
event with origin `parallel-tool-hint`. Measured effect (2026-11-18 ablation,
two local Ollama models, gemma4:e4b and cogito:14b): the same pass rate, 37%
fewer iterations and 33% to 39% fewer billed tokens, almost all of it on one
multi-tool task. Wall time barely moves on Ollama, which generates batched
calls one after another, so the saving is mostly prompt re-reads, not decode
time. Not yet measured on hosted providers.

`numCtxPolicy: "demand"` opts a run in to sizing Ollama's `num_ctx` to the
assembled prompt each iteration instead of a fixed per-model value (D-2026-07-30-I).
It only affects requests where `providerName === "ollama"` and only ever
GROWS within a run — Ollama reloads the model on any `num_ctx` change, so the
policy tracks a run-scoped high-water mark rather than shrinking back down.
Ships opt-in pending cross-model measurement; see
`wiki/Research/Harness-Reports/2026-09-15-num-ctx-demand.md`.

Fields whose "unset" state is meaningful (`toolIndexMaxEntries`, `toolSchemaBudget`,
`recencyBudgetChars`, `toolResultBudgetChars`, `promptDumpPathPrefix`) are
absent from the resolved harness — not `undefined` — when nothing sets them,
so a fallback distinguishes "no override" from "override of zero."

## Tool disclosure modes

Use `.withTools({ disclosure, schemaBudget })` to choose how permitted tools
are shown. The modes, the budget and how `"auto"` fills it are on
[Scoping and policy](/guides/tools/scoping-and-policy/#disclosure-how-permitted-tools-are-shown).
This section maps those modes onto the harness switches above, for code that
sets the switches directly.

`toolDisclosureMode` (set on a `ContextProfile`, or expanded with
`fromDisclosureMode()`) is shorthand for three switches: `lazyDisclosure`,
`toolDiscovery` and `toolIndex`.

| Mode | `.withTools` name | `lazyDisclosure` | `toolDiscovery` | `toolIndex` |
| --- | --- | --- | --- | --- |
| `"auto"` (default on `local` and `mid`) | `"auto"` | on | off | on |
| `"full"` | `"all"` | off | off | off |
| `"discover"` (default on `large` and `frontier`) | `"discover"` | on | on | off |
| `"index"` (deprecated alias of `"auto"`) | `"index"` | on | off | on |

`fromDisclosureMode()` expands a mode into a plain `HarnessConfig`, so you can
spread it and override any single field:

```ts
import { fromDisclosureMode } from "@reactive-agents/reasoning"
import { ReactiveAgents } from "@reactive-agents/runtime"

const agent = ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning()
  .withHarness({ ...fromDisclosureMode("discover"), verboseRules: true })
```

Each tier sets its default mode (`CONTEXT_PROFILES[tier].toolDisclosureMode`,
read through `defaultToolDisclosureMode()`): `"auto"` on `local` and `mid`,
`"discover"` on `large` and `frontier`. A run with no tier uses `local` on
Ollama and `mid` on other providers. `"auto"` works on any tier when you set
it. On the `local` tier the allocator ships needed tools in compact form,
which is its only tier-dependent rule. Precedence, highest
first: `.withTools({ disclosure })`, the switches on `.withHarness()`, the
`RA_*` environment flags, `contextProfile.toolDisclosureMode`, then the
tier default. `contextProfile.toolSchemaBudget` sets a budget below
`.withTools({ schemaBudget })`.

## Worked example: a small local model

A 4B–8B Ollama model with a handful of tools can do better with every schema
spelled out up front. Ask for `"all"` on `.withTools()` and set the other
switches on `.withHarness()`:

```ts
import { ReactiveAgents } from "@reactive-agents/runtime"

const agent = ReactiveAgents.create()
  .withProvider("ollama")
  .withModel("qwen3:4b")
  .withReasoning()
  // Every tool at full schema; the schema budget does not apply.
  .withTools({ builtins: "read", disclosure: "all" })
  .withContextProfile({ tier: "local" })
  .withHarness({
    verboseRules: true, // spell out the ReAct loop instead of assuming it
  })
  .build()
```

With a larger tool set, keep the default `"auto"` and lower or raise
`schemaBudget` instead.

## What this does not do

- **Adding the surface changed no defaults.** With no `.withHarness()` call
  and no `RA_*` variables set, every mechanism resolves to its built-in
  default. A later default change (such as `parallelToolHint`, on since
  v0.19.0) is decided on measurement and listed in the release notes.
- **`packages/tools/src/flags.ts` and `packages/a2a/src/flags.ts` are
  untouched.** They gate deployment/sandbox concerns in packages that cannot
  import `harness-flags.ts` without a dependency cycle — a different problem
  from the one this surface solves.

## What's Next

- [Harness Control Flow](/features/harness-control-flow/) — the entropy sensor and reactive controller mechanics this config surface tunes
- [Reasoning](/guides/reasoning/) — how tool disclosure mode changes what a strategy sees each iteration
- [Local Models](/guides/local-models/) — where the tightest disclosure postures matter most
