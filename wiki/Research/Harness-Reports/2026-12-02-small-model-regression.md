---
type: research
status: complete
created: 2026-12-02
updated: 2026-12-02
tags: [harness-report, small-models, cortex, mcp, notion, disclosure, exit-gate, regression, gemma4, qwen3.5]
---

# Small-model regression in Cortex chat: root failure modes

**Owner:** harness-warden. **Question:** did small local models (gemma4:e4b, qwen3.5) regress in Cortex chat, and why
does it look like "a context loop again"? **Measured on:** `d96300ac3` (clean worktree, the pushed release
candidate), with zero-token pins at `v0.19.1` (`a4c80c476`), `2b0f90dc0~1`, `2b0f90dc0`, `d8060cfab~1` and `d8060cfab`,
and live comparison cells at `2b0f90dc0~1` and `dc7cab369` (the path-addressed recovery hint, which landed
during this mission). Every probe ran from its own clean `git worktree`; the shared checkout was not used.

## Answer

Harness defects plus one model-capability gap explain every small-model failure in the recorded Cortex runs
and in the probe, and all of them reproduce on `d96300ac3`. **Release-blocking: C1, C2, C9, and C3 for the
owner's titled-page task.** Two are regressions from 2026-12-01, proven zero-token against v0.19.1:

1. **The exit gate demands a write tool the model cannot see (C1).** `2b0f90dc0` made the requested write
   (`notion/notion-create-pages`) blocking open work. `d8060cfab` capped what `discover-tools` may disclose by
   the tool schema budget, and the 3.2k-token Notion descriptor is the first tool cut. In `discover`
   disclosure the model never gets the tool, keeps writing the report as text, and the gate refuses it each
   time. That refusal loop is what looked like "a context loop". `discover` is the tier default on large and
   frontier models, so this is not small-model only: gemini-3.1-flash-lite hit it 3 of 3 times.
2. **Plan mode refuses the plan (C2).** The same `2b0f90dc0` item blocks a plan-posture answer, because the
   write has not happened, which plan posture forbids. Every plan-posture run in the Cortex store failed (2 of
   2, two tiers).

Two are pre-existing and present in v0.19.1:

3. **Plan-posture todo cap deadlock (C9), the actual context-growth loop.** The per-round todo cap counts
   duplicate adds, so a model that records its plan as one-item adds can never finish it. The thread grows
   about 1k tokens per iteration to the early stop (gemma4:e4b 0/3, 118k tokens a run).
4. **"Retry system" (C4).** A harness rejection is booked as a failed tool named `system`, and recovery
   guidance tells the model to retry it.

And one capability gap, not a regression: small models mis-fill the nested Notion schema (`title` on the page
object, `properties.title` as rich text, `creation_mode` inside `pages[]`), and the recovery hint shows only
the top-level shape, so they repeat the error until the early stop (C3, C6). Inside that gap sits one more
harness bug: a malformed JSON-encoded array argument is wrapped as a one-item array by healing, so the model
is told "item 0 is string" instead of "your JSON does not parse" (C3b, pre-existing; first misread as the
validator's comma split, corrected in "After fixes").

The owner's hypothesis holds in part. Every failure in the probe needs the complex MCP surface or plan
posture: simple tools passed 9/9 on gemma4:e4b with the same task shape and the same disclosure modes, while
the Notion tool passed 8/13 (see the matrix). But complexity alone is not the cause: with the tool on the wire (`auto`
disclosure) the plain Notion task passed 6/6 on gemma4:e4b and qwen3.5, and a 77-tool Notion catalog passed
3/3. The failures come from how the harness ships and gates that tool, plus the hint. All are fixable in the
harness.

## Live probe on HEAD, split by tool surface

`scripts/probe.ts` drives `agent.session().chat()` (the call Cortex chat makes) with an AgentConfig that
mirrors the failing session: reactive strategy, 16 iterations, temperature 0.7, the Cortex tool-chat persona,
`recall` + `todo` meta tools, origin `cortex-chat`. Local Ollama only; nothing leaves the machine.
`crypto-price` and `web-search` are local tools with canned results. Notion is `scripts/mock-notion-mcp.ts`, a
stdio MCP server that serves the 77 real Notion tool schemas recorded in Cortex's MCP cache and validates
arguments like the real server: its messages match the recorded ones (`pages.0: Unrecognized key: "title"`,
`pages.0.properties.title: Invalid input`; the only difference is an `MCP error -32602:` prefix the
framework's MCP client adds to a JSON-RPC error). The control write tool is `save-page(title, markdown)`.
A cell passes when the run did not fail **and** the requested write succeeded (plan cells: not failed, no
write). The host was shared with the owner's live Cortex session (mimo-v2.6 loaded on the same GPU), which
slowed runs but does not change pass/fail; it starved qwen3:4b (one run hit the 400 s timeout), so qwen3:4b
has no usable cells.

Pass n/N (mean tokens per run). Validation errors are mock-server rejections across the cell.

| Arm | Tool surface | Disclosure | gemma4:e4b HEAD | qwen3.5 HEAD | gemma4:e4b `2b0f90dc0~1` | gemma4:e4b `dc7cab369` |
|---|---|---|---|---|---|---|
| `notools` | none (prices in the prompt) | n/a | 1/1 (0.6k) | | | |
| `simple-discover` | flat `save-page` | `discover` | 3/3 (9.9k) | 1/1 (11.8k) | | |
| `simple-auto` | flat `save-page` | tier default (`auto`) | 3/3 (6.7k) | | | |
| `simple-title-auto` | flat `save-page`, titled-page wording | `auto` | 3/3 (7.0k) | | | |
| `mcp-discover` (Cortex mirror) | Notion `create-pages` (complex) | `discover` | **1/4** (29k), 4 validation errors | 2/3 (47k), 7 errors | 2/3 (20k) | |
| `mcp-auto` | Notion `create-pages` | `auto` | 3/3 (14k), 1 error | 3/3 (23k), 3 errors | | |
| `mcp-catalog77` | all 77 Notion tools | `auto` | 3/3 (16k), 0 errors | | | |
| `mcp-title-auto` | Notion `create-pages`, titled-page wording | `auto` | **1/3** (28k), 7 errors | 2/3 (36k), 3 errors + 5 calls mangled before the server (C3b) | | 2/3 (13k), 3 errors |
| `plan-mcp-auto` | Notion, plan posture | `auto` | **0/3** (118k) | | **0/3** (105k) | |
| `plan-simple-auto` | `save-page`, plan posture | `auto` | **0/3** (129k) | | | |

Not counted: the first `mcp-catalog` cells (3/3 "pass") ran with no allow-list, which dropped the host
`crypto-price` and `web-search` (C8); the model wrote invented prices to the page. qwen3:4b: one
`mcp-discover` run timed out at 400 s on the contended GPU; no qwen3:4b cell is reported.

**Coverage gaps (honest):** the brief asked for n ≥ 3 per model and task. Met for gemma4:e4b on every arm and for
qwen3.5 on `mcp-discover`, `mcp-auto` and `mcp-title-auto`. Not met: qwen3.5 `simple-discover` (n=1),
qwen3.5 simple-auto, simple-title, plan and no-tools arms (not run), and every qwen3:4b cell (host contention).
Both probe models are the local tier; the frontier-tier evidence for C1 and C2 is the recorded Cortex
gemini runs, not the probe. At n=3 a cell's standard error is about 27pp, so single-cell gaps under that are
noise; the conclusions rest on the zero-token pins and on patterns that repeat across cells and models.

**What the split says.** Every failing cell needs either the complex MCP surface or plan posture. Simple tools
passed every cell, including under `discover`. The complex tool passes when it is on the wire and the task does
not ask for a page title (`mcp-auto` 6/6, `mcp-catalog77` 3/3), fails when `discover` hides it (C1), and fails
when the task asks for a titled page (C3: `mcp-title-auto`). Plan posture fails at 0/3 with or without the
complex tool (`plan-mcp-auto` 0/3, `plan-simple-auto` 0/3, same todo-cap loop), so C9 does not depend on the tool surface. No cell showed a too-large catalog,
tool-selection confusion among the 77 similar Notion tools, or context overflow; with all 77 permitted, the
allocator shipped 15 tools within the 4,000-token budget and gemma4:e4b picked the right one every time.
`rax-diagnose attribute` on the HEAD probe traces: `harness:tool-not-offered` on both failing
`mcp-discover` gemma4:e4b runs, `harness:stall-after-work` on the failing title runs.

## The recorded Cortex runs (read-only, `apps/cortex/.cortex/cortex.db`)

All runs below are the same Cortex chat session: tools `crypto-price`, `web-search` and one Notion MCP tool
(`notion/notion-create-pages`, 13.1k wire chars, about 3.3k tokens), reactive strategy, 16 iterations,
temperature 0.7. Disclosure was set to `discover` in the session's raw config (`rawConfig.tools.disclosure`),
not by a tier default, for the runs from 20:30 to 20:44; the 20:53 and 20:55 runs used the `auto` default
(table below). The framework version is not recorded in the trace (see
instrument gap G1 below); every run is after `2b0f90dc0` (16:15) and `d8060cfab` (17:48).

| Run | Model | Ending | Loop shape | Class |
|---|---|---|---|---|
| 01M8T6BSGT801Z6XRYF78BAXNJ | gemma4:e4b | failed, `stall_deliverable` (9 calls) | 5 text answers refused (thread stays at 11 messages, so each is regenerated near-identically); gate says "use the notion/* tool"; Notion never on the wire; one blind call with no schema (`content`, `title`) then terminate | C1, C4, C6 |
| 01M8T6EEVK0DXEJ65GQXENE6QY | gemma4:e4b | failed, `dispatcher-early-stop` (7) | blind Notion call (not on the wire), then schema shipped after the error; 3 more calls, each a different validation error; early stop at iteration 7 of 16 | C1, C3, C6 |
| 01M8T6GANA0887SK0HPRJA1N1N | gemma4:e4b | failed, `loop_graceful` (9) | plan posture; plan presented twice, refused twice by the exit gate (write not done); then 6 rephrased `todo add` calls (plan-todo-churn) until loop resolution | C2 |
| 01M8T6HG25AGV63Z6PMTMJQQ0V | gemma4:e4b | completed (4) | "Execute the plan" turn; report returned as text, Notion never written, success | silent non-write |
| 01M8T6JQ5388M6FW3EAY0M3ASM | gemma4:e4b | completed, plan-execute-reflect (39 calls, 144k tokens) | planner authored `{title, content}` with no schema; the identical failing call ran 12 times across 9 replans; three verify calls said UNSATISFIED; run still ended success | C7 |
| 01M8T6SN1FT7G8R1F6GYXTH54F | gemma4:e4b | failed, `stall_deliverable` | as BSGT | C1 |
| 01M8T60PWGYD7WPAKAWEW8W4ZS | cogito:14b | stopped by user (8) | gate names `notion/notion-create-pages`; not on the wire; model web-searches "Notion API" docs and re-fetches prices (duplicate guard x5) | C1 |
| 01M8T64D8C0RVWEX860K83QJ2M, 01M8T670PWZ2VT66HGNHEHPVZP | inkling-2-mini | failed at iteration 0 | `llama-server startup failed ... cudaMalloc failed: out of memory` | environment, not harness |
| 01M8T7ARZPR99J2HKG4Q23FV25, 01M8T7CT02KMFD06PKQ9CPJ914 (20:53, 20:55, `auto` disclosure, new wording "with a Proper title") | gemma4:e4b | failed, `dispatcher-early-stop` / `stall_deliverable` | Notion on the wire; 3 calls, errors `Unrecognized key: "title"`, then `properties.title: Invalid input`; hint lists `properties: object`; "Retry system" signal | C3, C4, C6 |

**Disclosure regime per run** (`run-started.config.disclosure`: mode / source / schema budget). The
disclosure default moved three times on 2026-12-01: before `ba8e119ff` (13:12) local chat ran `index`
(`discover` only if picked); from `ba8e119ff` `auto` on every tier; from `e4c1ea4c0` (19:38) `auto` on local
and mid, `discover` on large and frontier. The recorded runs do not depend on which default was live:

| Runs | Time | Disclosure | Regime |
|---|---|---|---|
| mimo-v2.6 x6 | 16:46 to 17:10 | `auto` / default / 4000 | `ba8e119ff` default (auto everywhere) |
| cogito:14b 60PW, inkling x2, gemma4:e4b BSGT, EEVK, GANA, HG25, JQ53, SN1F | 20:30 to 20:44 | `discover` / `withTools` / 4000 | explicit user choice in the session's raw config; no default applied |
| gemma4:e4b 7ARZ, 7CT0; mimo-v2.6 x4 | 20:53 to 21:18 | `auto` / default / 8000 | `e4c1ea4c0` local default; budget 8000 from the session |

So every C1 run had `discover` because the session asked for it, and the two later `auto` failures are C3
(schema fill) with the write on the wire.

**Memory.** Ruled out as a cause. Every local run had `mechanisms.memory: false`; each run's
`MemorySnapshot` shows 0 episodic, 0 semantic and 0 working entries; no failing run called `recall`.
The poisoned capability-claim memories (Telegram agent, deleted 2026-12-01) were never loaded into these runs.
No `cortex-run-smoke-*` test-provider rows remain in the store, and no test-provider run is used as evidence
here.

`rax-diagnose attribute` agrees on the dominant class: `harness:tool-not-offered` (decisive) on EEVK and SN1F,
`harness:stall-after-work` on BSGT. Its other verdicts are instrument faults (G2, G3 below).

Older evidence: v0.19.1-era qwen3.5 runs of the same crypto task **without** a Notion write
(01M7TSZ664R5RZP1TR3GAQ3J10 and four more, 2026-11-08 and 11-19) ended 5/5 success. The gemma4:e4b cohort of
2026-11-18/19 (45 runs, no-tool and simple-tool tasks) ended 36 success, 0 stall or tool-not-offered. No
earlier small-model run ever had the Notion write. So "regressed" mixes a new task shape (a complex MCP
write) with two new harness behaviours.

## Zero-token pins (scripted test provider, no model calls)

`scripts/zero-token-repros.ts` and `scripts/zero-token-r3-system-pseudo-tool.ts`. RED means the defect is present.

| Pin | v0.19.1 | `2b0f90dc0~1` | `2b0f90dc0` | `d8060cfab~1` | `d8060cfab` | HEAD `d96300ac3` |
|---|---|---|---|---|---|---|
| R1 requested write demanded but never on the wire (`discover`) | GREEN (no demand) | GREEN (no demand; write shipped) | GREEN (demanded; shipped) | GREEN (demanded; shipped) | **RED** | **RED** |
| R2 plan posture refused for an unmade write | GREEN | GREEN | **RED** | n/a | n/a | **RED** |
| R3 harness rejection booked as failed tool `system` | RED | n/a | n/a | n/a | n/a | RED |
| R4 plan-posture todo cap counts duplicate adds (plan never completes) | RED | n/a | n/a | n/a | n/a | RED |

R1 is the interaction of two commits: `2b0f90dc0` turned the demand on, `d8060cfab` took the tool off the wire.
Before `2b0f90dc0` the same scripted run ended **success without the write** (silent non-write). So the
pre-December behaviour was not "working": it hid the missing write. The fix must keep the demand and ship the tool.

## Ranked failure-mode table

Frequency counts the recorded Cortex runs (local models unless noted) and the HEAD probe cells. "Reproduces
on HEAD" is n failing / N runs in the probe arm that isolates the mode. Short run ids are a distinctive substring
of the full ids in "The recorded Cortex runs" (BSGT = `01M8T6BSGT801Z6XRYF78BAXNJ`, 60PW = `01M8T60PWGYD7WPAKAWEW8W4ZS`,
4QYY = `01M8T4QYYNVYRSQY7K86CJE50J`, 4JR5 = `01M8T4JR5RKGACQCZARYR0CW0K`).

| Rank | Mode | Frequency (Cortex) | Run ids | Mechanism (HEAD) | Commit, evidence | Reproduces on HEAD | Release-blocking | Pinned repro |
|---|---|---|---|---|---|---|---|---|
| 1 | **C1** exit gate demands a write the tool surface never shipped (`discover`) | gemma4:e4b 4/6 gate-refusing runs, cogito:14b 1/1; also gemini-3.1-flash-lite 3/3, gemini-2.5-flash 1/3 | BSGT, EEVK, SN1F, 60PW; 4JR5 (gemini) | `open-work.ts:124` vs `tool-surface.ts:536-543,570`; `discover-tools.ts:284-295,317-320,338` | regression: `2b0f90dc0` (demand) + `d8060cfab` (cut); R1 GREEN at `d8060cfab~1`, RED at `d8060cfab` | gemma4:e4b `mcp-discover` 3/4 fail (simple-discover 0/3); `2b0f90dc0~1` 1/3 fail. qwen3.5 escapes it: it calls `discover-tools` a second time with "notion create page" in 3/3 runs (its one failure is C3) | **yes** (default disclosure on large/frontier; any user who picks `discover`) | R1 |
| 2 | **C2** plan posture: exit gate refuses the plan for the withheld write | 2/2 plan-posture runs (gemma4:e4b, gemini-3.1-flash-lite) | GANA, 4QYY | `open-work.ts:124` (posture-blind) | regression: `2b0f90dc0`; R2 GREEN at `2b0f90dc0~1`, RED at `2b0f90dc0` | masked live by C9 (runs die in the todo loop first) | **yes** (Cortex Plan mode on every tier) | R2 |
| 3 | **C9** plan-posture todo cap counts duplicate adds; plan never completes; thread grows ~1k tokens/iteration | live only in the probe (Cortex GANA churned on rephrased multi-item adds instead) | probe `plan-mcp-auto` x3 | `plan-todo-churn.ts:97-104,120` | pre-existing: `c6b6948df` (2026-11-17, in v0.19.1); R4 RED at v0.19.1 | gemma4:e4b `plan-mcp-auto` 3/3 fail (118k tokens/run), `2b0f90dc0~1` 3/3 fail; `plan-simple-auto` (flat `save-page`, no MCP) 3/3 fail, 129k tokens/run | **yes** for Plan mode on local models (0/3, 118k tokens a turn) | R4 |
| 4 | **C3** schema too complex to fill (nesting, placement, `properties.title` type); hint shows only the top level | gemma4:e4b 5/8 Notion runs had validation errors (23 errors, 0 successful Notion writes in Cortex) | EEVK, 7ARZ, 7CT0, JQ53 | `recovery-hint.ts:125-126` (+ `tool-formatting.ts:220-270`) | not a regression: no earlier small-model Notion write exists; the hint is unchanged | gemma4:e4b `mcp-title-auto` 2/3 fail (`simple-title-auto` 0/3); validation errors in 12 of 19 HEAD Notion runs | **yes** for the owner's titled-page task in default `auto`; the path hint landed as `dc7cab369` after the measured sha (early read: gemma4:e4b 2/3 vs 1/3, hint exercised once and not obeyed) | live: `mcp-title-auto` with the mock server; unit: the spike's path-subschema tests |
| 4b | **C3b** malformed JSON-encoded array argument wrapped as `[string]` by healing; misleading "item 0 is string" | probe only (not seen in Cortex) | probe qwen3.5 `mcp-title-auto` (HEAD rep 1, fix rep 2) | `packages/tools/src/healing/path-resolver.ts:99-117` (latent second defect: `input-validator.ts:178-181` comma split, fixed by `ff31468d4`) | pre-existing | qwen3.5 1/3 `mcp-title-auto` runs at HEAD and again 1/3 at `1177aa510` | no, but a small deterministic fix (tools domain warden) | unit: heal `{pages: "[{\"content\": \"a\" \"b\"}]"}` (malformed) against an `array` of `object` parameter; expect no `[string]` wrap and an error that names the JSON parse failure and its position |
| 5 | **C6** early stop 5 to 8 iterations into 16 while arguments still change | 4/4 gemma4:e4b early-terminated runs with ≥2 failed calls | EEVK, SN1F, 7ARZ, 7CT0 | `tool-failure-redirect.ts:25-30`; `emitters.ts:282` | pre-existing | follows C3 (same runs) | no (secondary; goes away with C3's fix) | `scripts/spike-early-stop-arg-change.py` |
| 6 | **C4** harness rejection booked as failed tool `system`; "Retry system" guidance | gemma4:e4b 2 runs, gemini-3.1-flash-lite 1 | BSGT, 7CT0 | `think-guards.ts:259-260` → `requirement-state.ts:73,105-107` → `recovery-steering.ts:148,162` | pre-existing (R3 RED at v0.19.1) | yes (R3) | no, but a one-line fix; wrong guidance in every C1 run | R3 |
| 7 | **C7** plan-execute tool steps fill args with no schema; identical failing call x12; success despite UNSATISFIED verify | 1 | JQ53 | `strategies/plan-execute/step-executor.ts:253-289` | not dated | not probed (not the chat default strategy) | no | none yet (scripted plan-execute scenario) |
| 8 | **C8** host tool named like a builtin silently dropped; run then fabricates data and passes | probe only | probe `mcp-catalog` x3 (superseded arm) | builtin floor vs `.withTools({ tools })` | pre-existing (same at v0.19.1) | 3/3 fabricated, 3/3 "success" | no (rare naming), but the unverified fabrication is an honest-claims gap | `scripts/zero-token-catalog-check.ts` |
| n/a | inkling-2-mini fails at iteration 0 | 2/2 | 64D8, 670P | `llama-server ... cudaMalloc failed: out of memory` | environment | n/a | no | n/a |

C5 (refused answers regenerated near-identically) is how C1 and C2 look from the outside; it has no fix of its
own.

### Release gate: pinned-repro plan per blocking mode

Each owning warden turns its pin red in a test before the fix, then green with it. All pins are zero-token.

| Mode | Pin to land first (owner: reasoning domain warden) | Green means | Then verify live |
|---|---|---|---|
| C1 | R1 as a kernel test: `discover` disclosure, a task naming a write on an MCP server, a scripted model that answers in text after one lookup. Assert: whenever an exit-gate `outstanding` item names a tool, that tool is in the same iteration's `tool-surface-resolved.visible` | the gate never demands an unshipped tool | `mcp-discover` gemma4:e4b + qwen3.5 + one frontier model on its default `discover`, n ≥ 5 |
| C2 | R2: plan posture chat turn with a requested write; assert the presented plan ends the run `success` with no exit-gate denial naming the write | plan answer accepted | `plan-mcp-auto` two local tiers |
| C9 | R4: plan posture, six one-item `todo add` calls per turn repeated; assert all six rows are recorded by turn 2 | plan completes | `plan-mcp-auto` + `plan-simple-auto`, tokens per run back under ~15k |
| C3 | already landed with `dc7cab369` (path subschema tests); add the placement case (`Unrecognized key` → the level that declares it) and the valid-value example | hint names placement and a valid value | `mcp-title-auto` three tiers, n ≥ 5 (the D3 ablation) |

C4 (R3) is not blocking but is a one-line fix in the same code path as C1; land it with C1 so the C1 runs stop
telling the model to "Retry system".

## Mechanisms (HEAD `d96300ac3`)

- **C1 requested write never disclosed.** The gate side: `packages/reasoning/src/kernel/loop/open-work.ts:124`
  (named write, `evidence` basis, since `2b0f90dc0`) and `packages/tools/src/skills/completion-gaps.ts:85`
  ("Task mentions notion ... use the appropriate notion/* tool", which by its own comment checks hidden tools
  too). The surface side: strict `discover` shows meta + required + used + discovered only
  (`packages/reasoning/src/kernel/capabilities/reason/tool-surface.ts:536-543`, reason string at `:751`); the
  requested-write promotion from `2b0f90dc0` runs only in `auto` (`tool-surface.ts:570`). `discover-tools`
  appends task-relevant tools after the query matches, marks them discovered up to the schema budget, and
  prints only the appended tools it marked (`packages/tools/src/skills/discover-tools.ts:284-295`, budget cut
  at `:338`, priced from the full descriptor at `:317-320`). At `d8060cfab~1` the zero-token run's answer
  ended "Also needed for this task (now callable): notion/notion-create-pages(...)"; at `d8060cfab` that line
  is gone and the write is not even listed by name. The write is appended last and is the largest (full
  descriptor about 3.2k tokens by the raw recorded schema; the allocator ships it compact at 787), so it is
the one cut. The pin proves the cut flips at `d8060cfab`; which estimate pushed it over the 4,000 budget (the
kernel's descriptor form may be larger than the raw schema) was not isolated. The two sides of
  the harness disagree on what the model needs. Spike (`scripts/spike-gate-demands-hidden-tool.py`): of the
  Cortex runs whose exit gate refused or ended the run, the gate named an MCP tool that was not on the wire in
  gemma4:e4b 4/6, cogito:14b 1/1, gemini-3.1-flash-lite 3/3, gemini-2.5-flash 1/3. Not small-model specific:
  `discover` is the tier default on large and frontier (`packages/reasoning/src/context/context-profile.ts:181,191`).
- **C2 plan posture blocked.** `open-work.ts:124` adds the requested write as `evidence` regardless of posture;
  the file's own header (`open-work.ts:28-31`) says a plan-posture run's deliverable is its open rows. The exit
  gate refuses the plan (`metadata.outstanding` = the write); the model falls back to `todo add` churn, then
  `loop_resolution` ends the run. Every plan-posture run in the Cortex store failed this way: 2 of 2
  (gemma4:e4b 01M8T6GANA0887SK0HPRJA1N1N; gemini-3.1-flash-lite 01M8T4QYYNVYRSQY7K86CJE50J, 10 refusals).
- **C9 plan-posture todo cap deadlock (the real context loop).** Pre-existing since `c6b6948df`
  (2026-11-17, in v0.19.1). Plan posture caps todo mutations at 3 per act round, and the cap check runs before
  the duplicate check (`packages/reasoning/src/kernel/policy/plan-todo-churn.ts:120`), counting every `todo
  add` the round made, including adds that only restated a recorded row (`:97-104`). gemma4:e4b records its
  plan as six one-item `todo add` calls per turn and re-sends all six each turn: the first three are
  duplicates and use up the cap, the last three (rows 4 to 6) are refused, so the plan never completes and
  the model sends the same six again. Each refusal returns the whole list, so the thread grows by 7 messages
  and about 1k tokens per iteration (2.3k to 14.5k input tokens over 15 iterations, 90 todo calls, 118k
  tokens per run) until the dispatcher early stop. HEAD `plan-mcp-auto`: 0/3; `2b0f90dc0~1`: 0/3 with the same
  shape. Zero-token pin R4 is RED at HEAD and v0.19.1 (plan ends at 2 of 6 rows).
- **C3 schema too complex to fill.** Not a harness regression. The Notion schema nests `pages[]` objects with
  `additionalProperties:false`, a `properties` map whose values are `anyOf[string, number, array, null]`, and
  five-way `anyOf` parents. Small models put `title` on the page object, or pass `properties.title` as Notion
  API rich text. The recovery hint (`packages/reasoning/src/kernel/capabilities/act/recovery-hint.ts:125-126`)
  renders the top level only (`properties: object`, depth-2 cut and 600-char cap; learning audit
  2026-12-02 §4), and ignores the failing path the server names (`pages.0.properties.title`).
- **C3b a JSON-encoded array argument is mangled before the server (a harness bug inside C3). Corrected
  after the fix run; see "After fixes".** qwen3.5 sent `pages` as a JSON string
  (`"[{\"content\": \"# Cryptocurrency Market Report ...\"}]"`) five times in one `mcp-title-auto` run, and
  the call failed "item 0 is string" before it reached the server. My first reading blamed the validator's
  comma split (`packages/tools/src/validation/input-validator.ts:178-181`). That split is a real latent defect
  (fixed by `ff31468d4`), but it is not what this run hit: every one of these strings is **malformed** JSON
  (strict parse fails, "Expecting ',' delimiter"), and the healing stage runs first. Its type coercion
  (`packages/tools/src/healing/path-resolver.ts:99-117`) tries a strict `JSON.parse`, fails, and wraps the
  whole string as a one-item array, so the validator only sees `[string]` and reports "item 0 is string". The
  model reads that as a structure error and repeats the same malformed JSON (run ended `stall_deliverable`).
  Pre-existing, deterministic, any tier.
- **C4 "Retry system".** A completion-gap rejection is written as a failed tool result named `system`
  (`packages/reasoning/src/kernel/capabilities/reason/think-guards.ts:259-260`). `foldToolEvidence` counts it
  as an attempted tool (`packages/reasoning/src/kernel/capabilities/verify/requirement-state.ts:73,105-107`), so
  `permanentlyFailed` holds `system` and the recovery steering tells the model to "Retry system with corrected
  arguments" (`packages/reasoning/src/kernel/loop/runner-helpers/recovery-steering.ts:148,162`). Pre-existing
  (RED at v0.19.1).
- **C5 refused answers regenerated.** A refused text answer is not kept in the thread (11 messages on
  iterations 3 to 6 of BSGT), so the next request differs only in its guidance line and the model writes the
  same 4k-char report again. In the recorded Cortex runs this is the repetition the owner saw (context there
  stayed flat, under 8.2k of 32k tokens); the context-growth loop proper is C9. C5 is a symptom of C1/C2: the guidance
  asks for a tool the model cannot call or a write the posture forbids.
- **C6 early stop while the arguments change.** The tool-failure redirect escalates to early stop on its second
  fire whatever the arguments did
  (`packages/reactive-intelligence/src/controller/handlers/tool-failure-redirect.ts:25-30`); the
  repeated-identical-failure signal keys on (tool, error class), and its argument-variety suppression is on only
  under the long-horizon profile (`packages/reasoning/src/kernel/control/emitters.ts:282`). Spike
  (`scripts/spike-early-stop-arg-change.py`): in 4 of 4 gemma4:e4b runs (and 1 of 1 gemini-2.5-flash run)
  ended by `dispatcher-early-stop` or `stall_deliverable` after two or more failed calls, the last two
  executed calls had different arguments; they ended at iterations 5 to 8 of 16. The identical retry that trips the stop is the unexecuted pending
  call (`pending_batch:warn dropped`), so the stop is not wrong, only early: the model had just been told the
  wrong shape (C3).
- **C7 plan-execute tool steps.** A plan-execute tool step dispatches the planner's arguments with no model
  call (`packages/reasoning/src/strategies/plan-execute/step-executor.ts:253-289`). The planner prompt carried
  no schema (system prompt 74 chars, no tools), so it wrote `{title, content}` 12 times. The run ended success
  after three UNSATISFIED verify calls. Not the Cortex default strategy.
- **C8 builtin-name shadowing (probe finding).** A host tool passed with `.withTools({ tools })` whose name
  matches a builtin (`crypto-price`, `web-search`) is dropped from the catalog when builtins are off and no
  allow-list is set; no build warning. Zero-token repro: `scripts/zero-token-catalog-check.ts`
  (renaming to `coin-quote` makes it callable). Same at v0.19.1. In that state gemma4:e4b wrote Notion pages
  with invented prices ("$45,000 - $48,000") and literal "[Insert Current Price Here]", and the runs ended
  success: the verifier did not catch a deliverable with no lookup evidence.

## Failure classes → design changes

Ranked by leverage: failures removed per unit of complexity. Each reuses an existing mechanism; none adds a
new concept. Each needs its zero-token spike to go red first and an ablation on at least two tiers before it
becomes a default (the lift bar: at least 3pp lift, at most 15% token overhead, no per-task regression veto).

### D1 (rank 1): one owed-tool set, read by the exit gate and the tool surface alike

**Fixes:** C1 fully, C5 as a consequence, part of C6. **Change:** the tools the open-work predicate owes
(`requestedWriteTools` + `lookupTools`, `comprehend/requested-write.ts`) become a visibility pin in every
disclosure mode, shipped at least compact, the way `essential` already works in `auto`
(`tool-surface.ts:793-810`). The gate may only demand a tool the surface has shipped; if a tool cannot be
shipped (not permitted, over the window), the gate's item becomes advisory and says so. Second half:
`discover-tools` takes its task-relevant list from the same rule instead of the keyword scorer
(`act/tool-capabilities.ts:71-85`), and prices a tool at the presentation the allocator will ship (compact 787
tokens for `notion-create-pages`), not its full descriptor (`discover-tools.ts:317-320`).
**What exists:** the allocator already does this in `auto` (gemma4:e4b 3/3 with the write compact at 787 tokens);
`discover` and `index` paths never got it. **Spike:** R1 in `zero-token-repros.ts` goes GREEN; also count, over
the Cortex event store, runs where an exit-gate `outstanding` item names a tool absent from that iteration's
`ToolSurfaceResolvedEmitted.visible` (today: every C1 run). **Ablation rule:** arms `mcp-discover` and
`mcp-auto` on gemma4:e4b + qwen3.5 (local) and one frontier model on `discover` (its tier default), n ≥ 5;
KEEP if `mcp-discover` pass rate rises by at least 3pp on both tiers and `mcp-auto` does not drop.

### D2 (rank 2): in plan posture the recorded plan is the deliverable

**Fixes:** C2 and C9. Two small changes on one rule the code already states (`open-work.ts:28-31`: a
plan-posture run's open rows are its deliverable). (a) In plan posture, `requested-action` open-work items
are advisory, never blocking, as `derive-conditions.ts:756` and `contract/plan-declared.ts:63` already do for
contract conditions (`rails.posture === "plan"` declares nothing). (b) The per-round todo cap counts only
mutations that changed the list: a duplicate add the core list skipped is not a mutation
(`plan-todo-churn.ts:97-104,120`). **Spike:** R2 and R4 go GREEN at HEAD (R2 was GREEN at `2b0f90dc0~1`).
**Ablation:** correctness fixes, not new mechanisms; verify with `plan-mcp-auto` and `plan-simple-auto` on two
local models, pass = run not failed and every step recorded, plus token count per run (today about 118k).

### D3 (rank 3): path-addressed recovery hint, plus "where this key belongs"

**Fixes:** C3, most of C6 (a model that gets the right shape stops repeating). **Change:** landed during
this mission as `dc7cab369` (after the measured sha; `attend/recovery-schema.ts`): render the subschema at the failing path
(`pages.0.properties.title` is `string | number | array | null`). Add one case the spike text does not
mention: for `Unrecognized key: "k"` at path P, name the level whose schema declares `k`
(`creation_mode` belongs at the top level, not in `pages[]`); qwen3.5 repeated that exact error 3 times in a
row on `mcp-discover`. **What exists:** the hint (`recovery-hint.ts:125`) shows the top level only; healing
fixes names and types, not placement. **Spike:** the learning audit's 131 fail-then-succeed pairs (68
explained by the path subschema); add the placement case and count it. **Ablation:** `mcp-title-auto` (the
owner's titled-page wording) with the mock server, gemma4:e4b + qwen3.5 + qwen3:4b, n ≥ 5; KEEP on at least
3pp lift on two tiers. The mock gives real Notion validation with no external writes.
**Early read (one tier, n=3, not a verdict):** gemma4:e4b `mcp-title-auto` at `dc7cab369` passed 2/3 (HEAD 1/3).
In the two passes no validation error happened, so the hint was not exercised there; that difference is
sampling. In the failure the new hint rendered correctly ("At pages.0.properties.title the tool expects:
string | number | array ... | null") and gemma4:e4b still sent an object twice, then hit the early stop. So the
path render is necessary but may not be enough for the smallest tier: add one schema-derived valid value at
the failing path (`"properties": {"title": "<string>"}`), the same shape the successful frontier calls used,
and measure it in the ablation as a second arm.

### D4 (rank 4): harness rejections are not tool failures

**Fixes:** C4. **Change:** `foldToolEvidence` skips harness pseudo-tools (`system`) as attempts, or the
completion-gap step stops booking itself as a tool result (`think-guards.ts:259-260`). Smallest change: add
`system` to the non-countable set in `requirement-state.ts:105-107`. **Spike:** R3
(`zero-token-r3-system-pseudo-tool.ts`) goes GREEN. No ablation needed (wrong text, no behaviour wanted).

### D4b (rank 4, tied): parse a JSON-encoded array before comma-splitting

**Fixes:** C3b. **Change (revised after the fix run):** `ff31468d4` fixed the validator's comma split for a
well-formed JSON string, but the observed strings are malformed and the healer wraps them first. In
`healing/path-resolver.ts:99-117`, use the same lenient repair (`healing/json-repair.ts`) instead of strict
`JSON.parse`, and never wrap a string that starts with `[` as a one-item array: if it does not repair, fail
with "`pages` is a JSON string that does not parse (at character N)" so the model fixes the JSON instead of
the structure. **Spike:** count string values for `array` parameters in the trace corpus that start with `[`
and how many strict-parse; the unit pin in the table goes green. No ablation (correctness).

### D5 (rank 5): early stop reads argument progress, not streak count

**Fixes:** the rest of C6. **Change:** reuse the existing arg-variety suppression (`emitters.ts:282`, today
long-horizon only) in the tool-failure redirect's escalation (`tool-failure-redirect.ts:25`): no early stop
while successive calls change the arguments and the error path changes. **Spike:** over the Cortex store and the
probe traces, count early stops where the last two failed calls had different arguments or error paths.
**Ablation:** default-off flag, `mcp-title-auto`, two local tiers; KEEP on lift with no token blow-up (the cap
is 16 iterations).

### Not ranked as release work

- **C7** plan-execute tool steps: give the planner the compact schema of each tool it names (the allocator's
  compact form), and route repeated identical step failures through the same F3 rule. Plan-execute is not the
  Cortex chat default.
- **C8** builtin-name shadowing: warn at build when a host tool's name equals a builtin that the current
  `builtins` setting hides. Tools-warden. Separately, a deliverable written with no lookup evidence (invented
  prices, "[Insert ...]" placeholders) passed verification: worth a verifier spike, not this release.
- **Catalog size, tool-selection confusion, context growth from tool results:** not observed. With all 77
  Notion tools permitted, gemma4:e4b still called the right tool 3/3 (`mcp-catalog77`); input context peaked at
  8.2k of 32k tokens in the failing Cortex runs. The one context-growth loop found is C9, and its growth comes
  from todo-list echoes, not tool results.

## After fixes

**Measured on:** `1177aa510` (dev HEAD, clean worktree `~/.cache/ra-small-model/fix`). It contains `592310aee`
(D1 owed-tool set, D2 plan posture and todo cap, D4 system pseudo-tool), `89b79ff37` (core todo-title
dedupe), `ff31468d4` (JSON array argument parsing) and `dc7cab369` (path-addressed hint). Same probe, task
wording, mock Notion server, 400 s run timeout and ≤590 s cells as the HEAD baseline. `ollama ps` was empty
before the cells: the GPU was not shared this time (the baseline's was), so the time per run is not
comparable, but pass/fail is.

**Zero-token pins at `1177aa510`:** R1 GREEN (gate demands the write and the write is on the wire), R2 GREEN
(plan accepted, 0 gate blocks), R3 GREEN (`permanentlyFailed=[]`), R4 GREEN (plan 6/6 rows, 3 churn fires,
run not failed). All four were RED at `d96300ac3`.

Pass before (`d96300ac3`) → after (`1177aa510`), mean tokens per run after. Activity: runs where the new
guard events fired (event count). Raw tallies: `results-fix/summary.txt`, `results-fix/activity.txt`.

| Arm | Model | Pass before → after | Tokens/run after (before) | `owed-tool-pinned` | `open-work-advisory` | Remaining failures |
|---|---|---|---|---|---|---|
| `mcp-discover` | gemma4:e4b | 1/4 → **4/5** | 14k (29k) | 5/5 runs (20) | 0 | 1: two validation errors, early stop at iteration 4, abstained (C3/C6) |
| `mcp-discover` | qwen3.5 | 2/3 → **3/3** | 23k (47k) | 3/3 runs (10) | 0 | none |
| `mcp-auto` | gemma4:e4b | 3/3 → 4/5 | 14k (14k) | 0 (write already on the wire) | 0 | 1: never called the visible write; 4 empty replies after refusals; `stall_deliverable` (C5/C10) |
| `mcp-auto` | qwen3.5 | 3/3 → 3/3 | 26k (23k) | 0 (write already on the wire) | 0 | none |
| `plan-mcp-auto` | gemma4:e4b | 0/3 → **3/5** | 20k (118k) | 0 | 5/5 runs (6) | 2: plan text refused by the completion-gap guard (SHIFTED, see below); one rephrase-add loop to `max_iterations` |
| `plan-mcp-auto` | qwen3.5 | not run → 3/3 | 17k | 0 | 3/3 runs (3) | none; no completion-gap refusal in these runs |
| `simple-auto` (control) | gemma4:e4b | 3/3 → 5/5 | 8k (7k) | 0 | 0 | none |
| `simple-auto` (control) | qwen3.5 | not run → 3/3 | 11k | 0 | 0 | none |
| `mcp-title-auto` | gemma4:e4b | 1/3 → 3/5 | 26k (28k) | 0 | 0 | 2: validation errors (`title` on the page, `creation_mode` inside `pages[]`, `properties.title` as an object), then empty replies and `stall_deliverable` (C3) |
| `mcp-title-auto` | qwen3.5 | 2/3 → 2/3 | 25k (36k) | 0 | 0 | 1: malformed JSON `pages` string wrapped as `[string]` by healing, "item 0 is string" x4, dispatcher early stop (C3b; `ff31468d4` does not reach this case) |

**SHIFTED: plan text refused by the completion-gap guard (new failure class C11).** In plan posture,
`592310aee` made the open-work requested write advisory, but a second, older rejection path still fires: the
completion-gap guard in the final-answer guard chain
(`packages/reasoning/src/kernel/capabilities/reason/dispatch-think-response.ts:344-348` →
`think-guards.ts:228-266` → `packages/tools/src/skills/completion-gaps.ts:85`, "Task mentions \"notion\" but
no notion/* tool was called"). It has no posture check and emits no guard event; it books its rejection as a
`system` tool result (now non-counting, thanks to D4) and the plan answer is dropped. Seen in 3 of 5 gemma4:e4b
`plan-mcp-auto` runs; one of them then failed (`fix__plan-mcp-auto__gemma4_e4b__3`: a complete six-step plan
at iteration 2 was refused, the model went back to `todo` adds, `loop_graceful`). The Notion-free
`plan-simple-auto` task cannot trigger it (no MCP namespace in the task). Pin to add (R5): plan posture, task
naming an MCP server, scripted `todo add` then a text plan; assert no `Task mentions` tool-result and the run
ends success. R2 stayed GREEN because its scripted path never reaches this guard. Owner: reasoning domain warden
(think-guards) with tools (completion-gaps). The `592310aee` changeset's "Plan posture accepts the plan" is true for the
exit gate, not yet for this guard.

**Watch item: empty replies after a refusal (C10, pre-existing).** gemma4:e4b sometimes answers a refusal with
an empty reply (`end_turn`, no text, no tool call; its thinking took the turn). Before: 7 of 191 gemma4:e4b
think calls, mostly in `mcp-title-auto`. After: 20 of 131, now also in `mcp-auto` (9/25 calls, 3 runs). The
sample is small and the pattern predates the fixes, so this is not attributed to them. It ends runs only by way
of `stall_deliverable` and deserves its own spike (does the empty reply follow a specific guidance text?).

**Verdict per class (fix sha `1177aa510`; gemma4:e4b n=5, qwen3.5 n=3; local tier only):**

| Class | Verdict | Evidence |
|---|---|---|
| C1 write demanded but never shipped | **fixed** | R1 GREEN; `owed-tool-pinned` fired at iteration 0 in 8/8 `mcp-discover` runs; gemma4:e4b 1/4 → 4/5, qwen3.5 2/3 → 3/3; the one remaining failure had the write on the wire and failed on argument shape (C3) |
| C2 plan refused for the withheld write | **improved, shifted** | R2 GREEN; `open-work-advisory` fired in 8/8 plan runs (both models) and no exit-gate denial named the write; gemma4:e4b 0/3 → 3/5, qwen3.5 3/3; the plan text is still refused by the completion-gap guard (C11) in 3/5 gemma4:e4b runs (0/3 qwen3.5) |
| C9 plan todo-cap deadlock | **fixed** | R4 GREEN (6/6 rows); `plan-mcp-auto` tokens 118k → 20k (gemma4:e4b) and 17k (qwen3.5) per run, no dispatcher early stop in 8 plan runs; the 2 gemma4:e4b failures are C11 and one rephrase-add loop to the iteration cap, not the cap |
| C3 schema fill | **improved, not fixed** | gemma4:e4b `mcp-title-auto` 1/3 → 3/5; validation errors per run 2.3 → 1.0; the path hint renders, the placement case ("`creation_mode` belongs at the top level") is still missing. qwen3.5 2/3 → 2/3, its failure is C3b in both runs: `ff31468d4` fixed the validator's split for well-formed JSON, but the strings are malformed and healing wraps them (`path-resolver.ts:99-117`), so C3b is **no-change** |
| C4 "Retry system" | **fixed** | R3 GREEN; no "Retry system" text in any after trace |

**Across both models (after):** Notion arms (`mcp-discover`, `mcp-auto`, `mcp-title-auto`) 19/24 pass (before 12/19 at HEAD on the same arms), simple
control 8/8, plan 6/8. `rax-diagnose attribute --all` on the 40 after-runs (`results-fix/attribute-all.txt`):
33 not-failed, 3 `harness:stall-after-work` (C3/C10), 2 unattributed, 1 `model:bookkeeping-loop`, 1
`harness:plan-posture-veto` (the C11 run, mislabelled by G7). `harness:tool-not-offered` went from 2 in the
HEAD probe corpus to 0. qwen3.5 had no failure in `mcp-discover`, `mcp-auto`, `plan-mcp-auto` or
`simple-auto`. No regression: no arm that passed at HEAD got worse beyond one run of noise (gemma4:e4b
`mcp-auto` 3/3 → 4/5, the failure is C10 with the write on the wire).

**Still release-relevant after the fixes:** C11 (plan text refused by the completion-gap guard; 1 failure in
8 plan runs, refusals in 3 of 5 gemma4:e4b runs), C3/C3b (schema fill, about 1 run in 3 on the titled-page
task for both models), and the C10 watch item. C1, C9 and C4 are closed.

## After fixes, round 2

**Measured on:** `1b256024c` (dev HEAD, clean worktree `~/.cache/ra-small-model/fix2`), which adds `1b256024c`
(C11 plan-posture completion gap; D3 placement plus example value), `15ad344da` (C3b malformed JSON array:
typed parse error or safe repair) and `cedb9af27` (G7) to `1177aa510`. Same probe, wording, mock Notion server
and timeouts. `ollama ps` was empty before the local cells. Results: `results-fix2/` (`summary.txt`,
`activity.txt`, `attribute-all.txt`, `results.jsonl`, `mock-logs/`; traces local).

**Zero-token pins:** R1, R2, R3, R4 GREEN (`zero-token-repros.ts`, `zero-token-r3-system-pseudo-tool.ts`);
R5 GREEN (`packages/reasoning/tests/kernel/seam-completion-gap-posture.test.ts`, 145 pass with the healing and
hint pins).

| Arm | Model | `1177aa510` → `1b256024c` | Tokens/run | Notes |
|---|---|---|---|---|
| `plan-mcp-auto` | gemma4:e4b (n=5) | 3/5 → **4/5** | 35k | No completion-gap refusal booked in any run (`guard:completion-gap:warn` fired once: the refusal was skipped). The one failure: the model re-sent the same one-item `todo add` for 15 iterations and never presented the plan; every add answered "Nothing new added"; dispatcher early stop (C12, below) |
| `plan-mcp-auto` | qwen3.5 (n=3) | 3/3 → 3/3 | 23k | |
| `mcp-title-auto` | gemma4:e4b (n=5) | 3/5 → 3/5 | 17k | Hints render with the example value (`Example: "properties": {"Name": "<string>"}`); the failures were `title` on the page object (a key no level declares, so no placement line applies) and `properties.Name` as an object, then early stop. Model capability on this tier |
| `mcp-title-auto` | qwen3.5 (n=5) | 2/3 → **5/5** | 31k | All three new texts rendered live: "your JSON array does not parse (at char 3971: ...)" (C3b), "parent belongs at the top level (not at pages.0)" (D3 placement), and `Example:` values |
| `mcp-discover` | gemma4:e4b (n=5) | 4/5 → 4/5 | 14k | Regression guard holds; `owed-tool-pinned` in 5/5. The failure is C3 (`title` on the page, `properties.Name`) |

**Frontier check (gemini-3.5-flash, n=3, mock Notion only, keys from `.env`):**

| Arm | Disclosure | Pass | Tokens/run | Notes |
|---|---|---|---|---|
| `mcp-discover` | `discover` (explicit) | 1/3 | 59k | `owed-tool-pinned` fired every iteration in 3/3 runs; Notion on the wire from iteration 0 |
| `mcp-auto` | tier default = `discover` (large) | 2/3 | 48k | Notion on the wire from iteration 0 |
| `plan-mcp-auto` | default | **3/3** | 4k | `open-work-advisory` 3/3; plan accepted in 3 calls |

C1 and C2 are fixed on the frontier tier too: the write is shipped and the plan is accepted. The three frontier
failures are a different class (C13, below), not the gate.

**New or remaining classes:**
- **C12 duplicate-only plan turns never end (gemma4:e4b, 1/5).** In plan posture the model re-sends a `todo add`
  of a row already recorded; the churn guard answers "Nothing new added" and the loop repeats until the
  dispatcher stop (15 iterations, 35k tokens). After two duplicate-only rounds the harness could treat the
  recorded plan as the deliverable and end the turn (the plan-posture rule D2 already states). Attribution
  reads `environment:budget-cap` (gap G5).
- **C13 frontier pacing: the iteration budget runs out on one-call turns.** gemini-3.5-flash made 0 multi-call
  turns in its failing runs: 6 serial `web-search` calls, up to 9 `todo` calls, then `max_iterations` (16)
  or `stall_deliverable` before the write. The small models issue the four searches in one turn. The
  `parallel-tool-hint` signal was not injected in the gemini runs (mechanism on, but no signal event);
  hypothesis: it is gated on a calibrated `parallelCallCapability`, which gemini lacks. Not verified; spike:
  count `harness-signal-injected` with origin `parallel-tool-hint` per provider in the corpus.
- **C3 on the smallest tier.** gemma4:e4b still fails the titled-page task 2/5 with correct hints. The hint is
  doing its job; the remaining gap is model capability (or a learned per-tool lesson, the learning audit's
  option B).

**Verdict per class (round 2):**

| Class | Verdict |
|---|---|
| C1 | **fixed**, now on both tiers (local and frontier): owed tool shipped in every `discover` run |
| C2 | **fixed** (frontier 3/3, qwen3.5 3/3, gemma4:e4b refusals gone) |
| C11 | **fixed** (0 booked completion-gap refusals in 8 local plan runs; R5 GREEN) |
| C9 | fixed (unchanged since round 1) |
| C3 | **improved** (qwen3.5 2/3 → 5/5; gemma4:e4b 3/5 flat: model-capability residual) |
| C3b | **fixed** (parse error renders; qwen3.5 0 mangled calls) |
| D3 placement | **fixed** (renders live when a level declares the key) |
| New | C12 (gemma4:e4b plan, 1/5), C13 (frontier pacing, 3/9 gemini runs) |

## Instrument gaps found (harness-warden's own tools)

- **G1** The trace and the Cortex event store do not record the framework build (git sha or dist build time)
  a run used. A regression window can only be bounded by wall-clock commit times. Fix in `packages/trace`
  (`run-started.config`), producer side owned by runtime.
- **G2 (fixed in this mission)** `rax-diagnose attribute` said `model:never-engaged` for the plan-posture runs
  GANA (gemma4:e4b) and 4QYY (gemini-3.1-flash-lite): the posture withheld the tools and the exit gate refused
  the plan. `rulePlanPosture` only knew the `contract-coverage` and `give-up-gate` overrides. It now also
  matches a `gate-verdict` override after an exit-gate denial with outstanding items, as
  `plan-posture-veto/exit-gate` (`packages/trace/src/cause.ts`, `cause-description.ts`; pinned by
  `packages/trace/tests/cause-plan-posture-exit-gate.test.ts` with a scrubbed GANA fixture, two red-on-cut
  cases). Before/after `attribute --all`: Cortex 2026-12-01 corpus (42 runs) `model:never-engaged` 2 → 0,
  `harness:plan-posture-veto` 0 → 2; probe corpus (34 runs) `environment:budget-cap` 3 → 2,
  `harness:plan-posture-veto` 0 → 1; gemma4:e4b 2026-11-18/19 (45) and qwen3.5 (56) corpora unchanged.
  `bun run repo verify packages/trace` and `packages/diagnose` pass.
- **G5** The plan-posture cap deadlock (C9) reads `environment:budget-cap` (the dispatcher stop lands near the
  iteration cap). It is a todo-only harness loop: 90 of 90 calls were `todo`, but `ruleBookkeeping` accepts
  only `max_iterations|low_delta|switch|loop` endings (`packages/trace/src/cause.ts:612`), not
  `dispatcher-early-stop`. Not changed here (one attribution change per cycle).
- **G6** `attribute` cannot see fabrication: the catalog runs that wrote invented prices to the page read
  `not-failed`. Needs a grader or a lookup-evidence check; out of scope for the trace reader.
- **G7 (found after fixes)** The G2 rule matches any exit-gate denial with outstanding items. At `1177aa510`
  plan run `fix__plan-mcp-auto__gemma4_e4b__3` was denied only for "write the final answer (no answer has
  been written yet)" and still read `plan-posture-veto/exit-gate`. The rule should require a
  requested-action item (the withheld write), not any outstanding item. Not changed yet.
- **G3** `attribute` evidence says "notion/notion-create-pages never ran" when it ran and failed validation.
  It should say "never succeeded".
- **G4** Plan-execute run JQ5 is attributed `harness:evidence-truncated` (a web-search preview); the cause was
  12 identical planner-authored failing calls.

## Files

- Probe: `scripts/probe.ts` (Cortex chat mirror over `agent.session().chat()`), `scripts/mock-notion-mcp.ts`
  (stdio MCP server serving the 77 recorded Notion schemas, Zod-style validation errors, canned successes),
  `fixtures/notion-tools.json` (exported from Cortex's MCP tool cache; tool schemas only).
- Results: `results-summary.txt` (the matrix tally of every cell), `results-head/results.jsonl` (HEAD
  `d96300ac3`), `results-pre2b0/results.jsonl` (`2b0f90dc0~1`), `results-dc7/results.jsonl` (`dc7cab369`),
  `results-smoke/results.jsonl` (first two HEAD cells); each with `mock-logs/` (every Notion call and the
  mock's verdict) and `traces/` (raw run traces; multi-MB, keep local like other ablation traces).
- Zero-token: `scripts/zero-token-repros.ts` (R1, R2, R4), `scripts/zero-token-r3-system-pseudo-tool.ts` (R3),
  `scripts/zero-token-catalog-check.ts` (C8).
- Spikes over the Cortex store: `scripts/spike-gate-demands-hidden-tool.py` (D1),
  `scripts/spike-early-stop-arg-change.py` (D5).
- Readers: `scripts/dump-run.ts` (Cortex run timeline), `scripts/summarize.ts` (matrix tally).
- Reproduce: `git worktree add <dir> d96300ac3 && (cd <dir> && bun install && mkdir .probe && cp
  <report>/scripts/probe.ts .probe/) && timeout 590 bun <dir>/.probe/probe.ts --arm mcp-discover --model
  gemma4:e4b --n 3 --out <report>/results-head`. The probe must run from a worktree so `@reactive-agents/*`
  resolve to that checkout's `src`.
