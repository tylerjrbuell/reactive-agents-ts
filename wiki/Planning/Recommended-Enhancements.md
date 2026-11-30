---
aliases: [High-Leverage Backlog, Recommended Enhancements]
tags: [planning, backlog, prioritization]
updated: 2026-11-08
---

# Recommended Enhancements

**Purpose:** Running, curated list of the highest-leverage bug fixes and new
capabilities for users — distilled from GH issues, `wiki/Issues/Running Issues
Log.md`, and `wiki/Hot.md`, with each item spot-checked against the actual
codebase before inclusion (not just trusted from docs). This is a *curation*
layer on top of GH issues, not a replacement for them — every item here should
have (or get) a GH issue number.

**Convention:** Add items here only after a code-level spot-check confirms
the gap is still real. Remove/strike items once shipped, with the closing
commit/PR noted.

---

## 2026-10-12 sweep — full backlog re-ground (`execute-backlog` SCAN + GROUND)

**Sources read this pass:** all **27** open GH issues (titles + labels + full bodies +
comments), `bun run build` (**38/38** green), `bun run typecheck` (**68/68** green),
`bun test packages/runtime/test/as-unknown-as-ceiling.test.ts` (**green**), `wc -l` +
`grep -c "^export "` on every decomposition candidate, `wiki/Hot.md`, `wiki/Architecture/
DEBT-REGISTER.md` (B3 seam row + B3 census + wither census test rows), `wiki/Issues/
Running Issues Log.md` (via Hot.md pointers). **Baseline:** clean tree on `dev`,
build 38/38, typecheck 68/68.

### GROUND — every scored candidate re-verified against current code

| # | Claim | Result now | Disposition |
|---|---|---|---|
| 214 | 79–80 src vs ceiling 78; 265 tests vs ceiling 237 | src **74** ≤ 78; tests **237** ≤ 237 (exact); ceiling test **GREEN** | **STALE — already resolved** by the wire-or-delete hardening wave (commit `8de1df98`). Close with the recheck below; not code work. |
| 206 | `resolvePassOutput()` returns `null` on budget exhaustion; no abstention text | **VERIFIED** (`run-pass.ts:78-99`); the kernel/reactive path has no synthesis. `plan-execute.ts:1581` + `blueprint.ts:756` already emit honest-partial text on *token-budget* exhaustion — the gap is the **iteration-budget** kernel path. | REAL, highest user value |
| 217 | `reactive-agent.ts` 3,112 LOC | **3,263** (drifted +151) | REAL (drift) |
| 218 | `builder.ts` 3,081 LOC | 3,081 | REAL |
| 219 | `think.ts` 2,135 LOC | 2,135 | REAL |
| 220 | `arbitrator.ts` 1,908 LOC / 31 exports | 1,925 / 31 | REAL (drift) |
| 221 | `execution-engine.ts` 1,807 LOC | 1,817 | REAL (drift) |
| 222 | `iterate-pass.ts` 1,734 + `runner.ts` 1,703 | 1,734 + **1,826** (drift) | REAL |
| 213 | 9 SILENT withers need behavioral proof | Census + batch-1 precedent (`builder-seam-behavioral.test.ts`) confirmed. **~4 of the 9 are UNOBSERVABLE-DETERMINISTIC with the `test` provider** (`withA2A` needs a live server, `withCircuitBreaker`/`withStallPolicy`/`withGrounding` need live/grounded runs) — partial executability. | REAL, partial |
| 226 | `bounded-parallel.test.ts` real-`setTimeout` flake risk | VERIFIED (5–50 ms delays, no fake clock) | REAL, small |
| 33 | No OTel sampling / `ReasoningStepCompleted` nesting in tracing | VERIFIED (0 hits, re-confirmed) | REAL |
| 31 / 32 | No Langfuse / Braintrust exporter | VERIFIED (exporters dir unchanged) | REAL |
| 54 / 55 | No Mistral / Cohere adapter | VERIFIED | REAL |
| 34/36/42/43/44/45/48/49/51 | Phase D–G research benches / gates | Verified "still real" but **need live models (qwen3:14b) or τ-bench infra** — not executable in a dev-box 90-min budget | Parked, not scored |

### SCORE (blast × frequency × fix-cost-inverse; max 27)

| Item | Blast | Freq | Cost(inv) | Score |
|---|---|---|---|---|
| **#206** abstention synthesis (kernel path) | 2 (every budget-exhausted run) | 3 (routine path) | 2 (needs design pass) | **12** |
| **#33** OTel sampling + span nesting | 2 | 2 | 2 | **8** |
| **#213** wither batch 2 | 2 (public API surface) | 2 | 2 | **8** (×0.75 executability → ~6) |
| **#54/#55** Mistral/Cohere adapters | 2 (capability class) | 1 (opt-in vendor) | 2 | **4** each |
| **#226** bounded-parallel flake | 1 (test-only) | 1 | 3 | **3** |
| **#31/#32** Langfuse/Braintrust exporter | 1 | 1 | 2 | **2** each |
| **#217–222** decompositions | 1 (internal velocity) | 1 | 1 (large/uncertain) | **1** each |
| **#38/#50/#52** doc chores | 1 | 1 | 2–3 | 2–3 |

### Sprint batches (capped, score-sorted, package-coherent)

**Sprint 1 — highest user value:** #206 (abstention synthesis, kernel iteration-budget path).
**Sprint 2 — observability (one package):** #33 + #31 + #32.
**Sprint 3 — capability expansion (`llm-provider`, contributor-ready):** #54 + #55 (+ #38 doc).
**Sprint 4 — framework robustness:** #213 (observable subset) + #226.
**Sprint 5 — internal debt (per-package, one file at a time):** #217/#218/#221 (`runtime`), #219/#220/#222 (`reasoning`), #234.
**Housekeeping (no code):** close #214 with the recheck evidence above.

---

## 2026-09-23 sweep (second pass, same day) — fresh DISCOVER + sprint batching

**Trigger:** re-invoked with no args, immediately after the morning's backlog overhaul
(section below). This pass runs the DISCOVER step the morning pass time-boxed —
`bun test` full suite (not just `bun run build`) — and produces capped sprint batches
per the skill's BATCH step, which the morning pass didn't do explicitly.

**Sources read this pass:** `bun test` (full run, 9619 tests/1257 files — new signal,
not read this morning), `wiki/Architecture/DEBT-REGISTER.md` §3 (OPEN cross-cutting
gaps + §3b absorbed-open-work table, ~120 lines not read this morning),
`wiki/Failure-Modes/00 FM Catalog.md` (grepped for open 🔄 markers — all point to the
same pre-09 "Phase 1.5 M-series" framework already parked this morning, no new
candidates). `gh issue list --state all --search` dedupe checks for every new
candidate below.

### DISCOVER finding — dev branch test suite is red (2 of 4 failures root-caused this pass)

`bun test` on `dev` HEAD (`45d84d91`): **9586 pass / 4 fail** (up from the 2026-09-22
memory snapshot's 9454/2-fail — file count also grew 1235→1257, consistent with
in-progress judgment-layer work). Two failures isolated to
`judgment-comprehend-shadow-wiring.test.ts`: `askCallCount` off by exactly +1 in both
the small- and large-tool-roster cases. Read `judgment-classification.ts` end to end —
production chunking math is correct for the test's inputs; only one production call
site. Working hypothesis (UNVERIFIED, explicitly flagged as such in the filed issue):
a shared module-level `askCallCount` plus an un-scoped `Effect.forkDaemon` fiber
leaking a stray `ask()` call across sequential tests in the same file — a test-hygiene
bug, not a confirmed production double-fire. Filed as
[#215](https://github.com/tylerjrbuell/reactive-agents-ts/issues/215), P1, with the
production-double-fire alternative explicitly named as the P0 case to rule out first.
Other 2 failures (a live-model benchmark scenario inside `packages/trace/__tests__/layer.test.ts`)
time-boxed out — flagged in the issue for separate triage, not conflated with the
judgment-shadow finding.

### SCORE

| Item | Blast | Freq | Cost(inv) | Score | Status |
|---|---|---|---|---|---|
| #215 dev-red test regression | 2 (blocks clean merge of active WIP judgment-layer branch) | 3 (every `dev` test run hits it right now) | 2 (isolated to one test file + one shadow module) | **12** | VERIFIED (symptom); root cause is a stated hypothesis, not fully confirmed |
| #213 wither batch 2 | 2 | 2 | 2 | 8 | carried from morning sweep |
| #206 abstention synthesis | 2 | 3 | 2 | 12 | carried, previously filed, re-scored this pass — high freq (any budget-exhausted run) |
| #214 as-unknown-as ceiling | 1 | 1 | 3 | 3 | carried from morning sweep |

### DEDUPE note

`DEBT-REGISTER.md` §3b's "#39 per-entity requirements" (generic `cardinality:"per-entity"`
tool-coverage, still OPEN per the register) was considered for filing this pass but
**not filed** — it's already recorded in `wiki/Hot.md` "What's Next" #5 as a known,
disclosed, untouched backlog item with no owner decision to defer, but also no fresh
grounding done this pass beyond re-reading the existing register entry (no new
file:line evidence gathered). Left as a "needs go/no-go" flag rather than filed
speculatively — same disposition as the morning pass gave HS-236.

### Sprint batches (capped, score-sorted, mixed bug/capability)

**Sprint 1 — unblock `dev`, ship this week**
1. **#215** (score 12) — root-cause + fix the dev-branch test regression. Do this FIRST — it's blocking clean CI on active WIP.
2. **#206** (score 12) — abstention synthesis on budget exhaustion. Already scoped, needs the design pass called out in its own thread.
3. **#213** (score 8) — wither batch 2, pattern fully established, can run in parallel with #215/#206 (different files).

**Sprint 2 — contributor-facing backlog (good first issue / help wanted)**
1. **#54** Mistral adapter — re-verified real this morning, `good first issue`.
2. **#55** Cohere adapter — same.
3. **#38** README Named Users section — trivial, newly labeled `good first issue`.
4. **#214** (score 3) — as-unknown-as ceiling gap, mechanical, `good first issue`.

**Needs go/no-go (not filed, flagged for owner decision):**
- `DEBT-REGISTER.md` §3b "#39 per-entity requirements" — real, disclosed, untouched; no explicit defer decision recorded, but also not re-grounded this pass.

---

## 2026-09-23 sweep — full backlog overhaul, contributor-onboarding pass

**Trigger:** first "beginning to get contributions" sweep — full re-triage of all 22
open GH issues (not just new-candidate scoring), stale-issue closure, and a fresh
DISCOVER pass (build/test baseline, provider/exporter/template dir checks, TODO/FIXME
density).

**Sources read:** `gh issue list --state open --limit 200` (22 open, full titles +
labels, sorted by staleness), `gh label list` (full taxonomy), `wiki/Issues/Running
Issues Log.md` (full), `wiki/Hot.md` (full), `wiki/Planning/Recommended-Enhancements.md`
(this file, full), `wiki/Architecture/Specs/09-UNIFIED-PROGRAM.md` (§1-3, §7-9 —
sampled, ~180 of ~370 lines), `wiki/Architecture/DEBT-REGISTER.md` (grepped for
"wither"/"as-unknown-as", not read in full). Fresh discovery: `bun run build` (38/38
green), `ls packages/llm-provider/src/providers/` (6 files: anthropic, gemini, litellm,
local, local-probe, openai — groq/xai route through litellm per
`runtime.ts:64`), `ls packages/observability/src/exporters/` (3: console, file, otlp),
`grep TODO|FIXME packages/*/src` (33 hits, mostly regex-literal false positives or
already-tracked/deliberate stubs — no new candidates surfaced).

### GROUND — every open issue re-verified against current code/docs

| # | Title | Result |
|---|---|---|
| #62 | Roadmap Phase C→G tracker | **STALE — CLOSED.** `09-UNIFIED-PROGRAM.md` was rewritten in place 2026-08-12, replacing the Phase C-G letter sequencing entirely with a K/P/T strand model + Steps 0-6 ordered path (§7). The tracker followed a framework that no longer exists in the canonical doc. |
| #37 | multi-agent template (`create-reactive-agent`) | **STALE — CLOSED.** Body specs the template around `@reactive-agents/orchestration`, which AGENTS.md confirms was removed entirely in v0.14. Unbuildable as specced. |
| #124 | harness-convergence 3.2 composite confidence signal | **STALE — CLOSED.** Filed 2026-05-23, before the meta-loop overhaul (v0.14) and TypeSafe/Jev judgment layer (Sept 2026) shipped a per-iteration `assessment` trace event + `agent.judge()` shadow sites — the surface this issue targeted no longer matches the architecture. |
| #125 | harness-convergence 3.3 capability composition routing | **STALE — CLOSED.** Same disposition as #124. |
| #34, #45 | code-action bench vs reactive (qwen3:14b) | VERIFIED still open/real — code-action is still `promote-candidate` tier per AGENTS.md's live strategy registry, not GA. Not scheduled in 09's current Steps 0-6, so flagged parked (comment added), not closed. |
| #36 | Promote code-action → GA | VERIFIED, blocked on #34/#45. Comment added noting parked status. |
| #42, #43, #44 | M8/M10/M14 mechanism benches | **UNVERIFIED (sampled out)** — not re-grounded against current code this pass; flagged via comment for owner triage given they predate 09's WIP=1 path. |
| #48, #49, #51 | τ-bench gates | VERIFIED still real — `wiki/Hot.md` "What's Next" confirms the τ-bench environment bridge is deliberately tabled (2026-09-14 owner decision), not abandoned. Comments added clarifying tabled ≠ stale. |
| #50, #52, #38 | README/reproducibility doc chores | VERIFIED still real, independent of roadmap framing. #38 (Add Named Users section) labeled `good first issue` + `help wanted` — trivial, self-contained doc edit. |
| #54, #55 | Mistral / Cohere provider adapters | VERIFIED — `ls packages/llm-provider/src/providers/` confirms neither exists. Already correctly labeled `good first issue`/`help wanted`. |
| #31, #32, #33 | Langfuse/Braintrust exporters, OTel sampling | VERIFIED still open (re-confirmed exporters dir unchanged since 09-19 sweep). |
| #206 | Abstention synthesis on budget exhaustion | VERIFIED still open, still needs its own design pass per prior sweep note. |

### FILE — 2 new issues from fresh DISCOVER, both grounded and dedupe-checked

| Item | GH | Score | Why |
|---|---|---|---|
| Wither batch 2 — behavioral proof for 9 SILENT builder withers (withA2A, withAgentTool, withCircuitBreaker, withGrounding, withHarness, withMinIterations, withStallPolicy, withVerification, withVerificationStep) | [#213](https://github.com/tylerjrbuell/reactive-agents-ts/issues/213) | Blast 2 (public API surface) × Freq 2 (every builder user of these withers is currently unprotected against silent breakage) × Cost(inv) 2 (pattern fully established by batch 1, ~1-2hr/wither) = **8** | Fully specced in `DEBT-REGISTER.md` §B3 census with an existing 6-test precedent (batch 1, 2026-09-15) to follow — low-ambiguity, contributor-ready. |
| `as-unknown-as` cast ceiling gap (79 actual vs 78 declared ceiling) | [#214](https://github.com/tylerjrbuell/reactive-agents-ts/issues/214) | Blast 1 (single type-safety ratchet) × Freq 1 (CI-only surface) × Cost(inv) 3 (small, mechanical) = **3** | Carried in `wiki/Hot.md` "What's Next" since 2026-09-15, never filed as a GH issue — pure tracking gap, not a new finding. Labeled `good first issue`. |

### Contributor-onboarding labeling pass

Reviewed all 20 remaining open issues for `good first issue`/`help wanted` fit. Confirmed
correct on #54, #55 (already labeled) and #213/#214 (labeled at filing). Added to #38
(trivial README section addition — was missing both labels despite being genuinely
beginner-suited). No other open issue is small/self-contained enough to qualify — the
rest are either research-track (bench gates, M-series spikes) or require deep kernel/
harness context.

### Net result

22 open → **4 closed** (stale, superseded by architecture rewrites) → **2 filed**
(grounded, contributor-ready) → **20 open**, all re-verified or explicitly marked
unverified-sampled-out this pass. No item was silently re-ranked without a ground check.

---

## 2026-09-19 sweep

Method: `gh issue list` (23 open) + full read of `wiki/Issues/Running Issues
Log.md` + `wiki/Hot.md`. Small sample, not exhaustive — see note at bottom.

### Batch 1 — Ship-blocking (do first)

| Item | GH | Status | Why highest leverage |
|---|---|---|---|
| `createRequire(import.meta.url)` crashes every LLM provider on Cloudflare Workers at module scope (`packages/runtime-shim/src/{fs,hash,database,spawn,serve,glob}.ts`) | [#205](https://github.com/tylerjrbuell/reactive-agents-ts/issues/205) | Open, filed today | Structural, not cosmetic: blocks the entire Cloudflare Workers template (#59) and every provider on that runtime target, not just the PR under review. Confirmed via live `wrangler dev` smoke test (not just a bundle dry-run) — the bug is invisible to `wrangler deploy --dry-run`. Fix is small (move `createRequire` into function scope / lazy-init) relative to the blast radius. |
| Cloudflare Workers template (`create-reactive-agent`) | [#59](https://github.com/tylerjrbuell/reactive-agents-ts/issues/59) | Open, blocked by #205 | Expands the framework's deployable-runtime surface (edge/serverless) — a capability class, not a bugfix. Currently blocked on #205; sequence #205 first. |

### Batch 2 — User-facing quality gap (do next)

| Item | GH | Status | Why highest leverage |
|---|---|---|---|
| No honest abstention synthesis when budget exhausts with no valid output — agent ships silent empty output instead of "I couldn't complete this, here's what I tried" | [#206](https://github.com/tylerjrbuell/reactive-agents-ts/issues/206) | **Filed this sweep** (was only tracked as HS-239 in the wiki, never migrated to GH) | Spot-checked directly: `resolvePassOutput()` (`packages/reasoning/src/kernel/loop/run-pass.ts:78-99`) confirmed to return `null` on budget exhaustion with no valid thought — read the function body, not inferred. This hits *every* long-running/budget-constrained task that doesn't finish in time, which is a common real-workload path, not an edge case. The prior related bug (RA shipping a *lying* continuation message in this same path) was already fixed (HS-237, 2026-09-09); this is the follow-on gap that fix intentionally left open. Competing framework (Mastra) handles the equivalent case with a compliant abstention message on the same bench task/model. |

### Batch 3 — Framework-wide determinism gap (documented, not yet scoped into an issue)

| Item | GH | Status | Why leverage is real but lower-priority |
|---|---|---|---|
| No deterministic, free (non-LLM) tool-requirement inference — tasks with no `.withRequiredTools()`/`TaskContract` are fully permissive by default; whether a needed tool gets called is left to first-iteration model sampling alone | Not filed (HS-236 in Running Issues Log, explicitly "document, don't build" per user decision 2026-09-03) | Documented only | Real structural gap (confirmed: `packages/runtime/src/builder/contract-tool-set.ts:100-113`), but the prior LLM-based classifier attempt for the same problem was already killed for 0pp lift at +25-167% token cost — so a cheap regex-based version needs real scoping (file-write-only vs. broader verb coverage) before it's issue-worthy. Left un-filed deliberately; flagging here so it isn't lost, not recommending immediate action.

### Backlog debt (lower leverage, tracked already — not re-litigated this sweep)

`as-unknown-as` cast ceiling gap (79 vs 78, pre-existing, `wiki/Hot.md` "What's Next" #3), Wither batches 2-4, τ-bench environment bridge (tabled), #39 per-entity requirements, #44 kernel→engine signal unification. All already tracked in `wiki/Hot.md` — not duplicated here since they're internal-debt rather than user-facing-capability items.

---

## 2026-09-19 sweep (second pass, same day)

**Context:** a first sweep ran earlier today (the "2026-09-19 sweep" section
above) and produced #205, #59, #206, and the documented-not-filed HS-236
item. This pass explicitly dedupes against that section — none of those four
are re-scored or re-listed below.

**Sources read this pass:** `gh issue list --state open --limit 200` (26 open,
full titles/labels — same list re-read, no new issues since the morning
sweep); `~/.claude/projects/.../memory/MEMORY.md` (full, incl. linked
`Current Status`/`Architecture` sections); `wiki/Hot.md` (full, ~150 lines);
`wiki/Architecture/DEBT-REGISTER.md` (head + tail sections, ~250 of its
~600 lines — **sampled, not exhaustive**, it is a large historical file and
most of §2/§2b is already marked RESOLVED); `wiki/Failure-Modes/00 FM
Catalog.md` (head, ~180 of its lines — **sampled**, scanned for open 🔄
markers only); `wiki/Issues/Running Issues Log.md` (head ~150 lines —
**sampled**, this file is ~640 lines per the morning sweep's own note and
was not re-read in full this pass, since the morning sweep already read it
in full and nothing in Hot.md/MEMORY.md flagged a change to it today).
**Skipped entirely:** every closed GH issue, the 09-UNIFIED-PROGRAM spec,
wiki/Architecture/Specs generally, and all `wiki/Research/Debriefs/*` files
beyond what MEMORY.md already summarizes.

### GROUND — new candidates checked against live code

| Candidate | Claim source | Check performed | Result |
|---|---|---|---|
| Langfuse exporter (#31) | GH #31, open since 2026-05-15 | `ls packages/observability/src/exporters/` | **VERIFIED** — only `console-exporter.ts`, `file-exporter.ts`, `otlp-exporter.ts` exist; no Langfuse-specific exporter. (Note: package was `@reactive-agents/observe` when filed, renamed to `@reactive-agents/observability` since — same gap, different path.) |
| Braintrust exporter (#32) | GH #32, open since 2026-05-15 | Same directory listing | **VERIFIED** — same finding as #31, no Braintrust exporter. |
| OTel sampling + `ReasoningStepCompleted` nesting (#33) | GH #33, open since 2026-05-15 | `grep -n "sampl" packages/observability/src/tracing/*.ts` → 0 hits; `grep -rl "ReasoningStepCompleted" packages/observability/src/` → 0 hits (only in `debugging/thought-tracer.ts` and `metrics/metrics-collector.ts`, not tracing) | **VERIFIED** — no sampling logic in the tracing layer; `ReasoningStepCompleted` isn't consumed by the tracer for nesting either. |
| Wither batch 2 (9 SILENT withers: withA2A, withAgentTool, withCircuitBreaker, withGrounding, withHarness, withMinIterations, withStallPolicy, withVerification, withVerificationStep) | `wiki/Architecture/DEBT-REGISTER.md:124` (B3 census, 2026-09-15) | Read the census row directly | **VERIFIED** as a real, current, enumerated backlog — but already recorded in this file's "Backlog debt" section above and in `wiki/Hot.md` "What's Next" #2. Not re-scored; would fragment the record to re-list it. |
| GH #62 Roadmap milestone tracker (priority:p1) | `gh issue list` | Read issue via list metadata (title only — body not fetched, program-management tracker not code work) | **UNVERIFIED (sampled out)** — did not open the issue body this pass; excluded from scoring as non-code (program-management), consistent with the morning sweep's same call on this issue. |
| #55 Cohere adapter, #54 Mistral adapter (good-first-issue, area:providers) | `gh issue list` | Not grounded against `packages/llm-provider/src/adapters/` this pass | **UNVERIFIED (sampled out)** — plausibly still real gaps (both open since 2026-05-15) but not spot-checked; time-boxed out. |
| Remaining open issues #34/#36/#37/#38/#42/#43/#44/#45/#48/#49/#50/#51/#52/#124/#125 | `gh issue list` | Titles read only | **UNVERIFIED (sampled out)** — mostly Phase D–G research/doc-chore items already sequenced by the roadmap; not independently re-verified this pass. |

### SCORE

| Item | Blast radius | Frequency | Fix cost (inv.) | Score | Status |
|---|---|---|---|---|---|
| #33 OTel sampling + span nesting | 2 (all OTel/observability users at scale — cost control) | 2 (common non-default path: anyone running tracing in production) | 2 (moderate, isolated — sampling policy + nesting fix inside `tracing/`) | **8** | VERIFIED, already filed |
| #31 Langfuse exporter | 1 (one narrow integration path) | 1 (opt-in, vendor-specific) | 2 (moderate — new exporter implementing existing interface) | **2** | VERIFIED, already filed |
| #32 Braintrust exporter | 1 | 1 | 2 | **2** | VERIFIED, already filed |

No new GH issues filed this pass — all three scored candidates are already
open (#31/#32/#33), so step 5 (FILE) has nothing new to do. Scores are low
relative to this morning's #205 (ship-blocking, high blast radius); this
pass did not surface anything of comparable severity in the time-boxed
sample. That itself is a finding: the morning sweep likely already claimed
the highest-signal items visible from a cheap scan.

### Sprint 4 (opportunistic, low urgency) — observability exporter debt

5. Scope #33 (OTel sampling + span nesting) — highest-scored surviving item this pass, but still moderate (8/27); reasonable to bundle with #31/#32 into one observability-focused sprint rather than schedule alone.
6. #31 + #32 (Langfuse/Braintrust exporters) — same shape as #33, low individual leverage (2/27 each), bundle together if picked up.

**Not re-litigated (already tracked, see sections above):** #205, #59, #206, HS-236, wither batch 2, `as-unknown-as` ceiling gap, wither batches 3-4, τ-bench bridge, #39, #44.

---

## Prioritized execution plan (sprints)

**Sprint 1 (this week) — unblock Workers support**
1. Fix #205 (`createRequire` lazy-init in `runtime-shim`) — small, isolated, high blast-radius payoff.
2. Land #59 (Cloudflare Workers template) once #205 is verified fixed with a live `wrangler dev` smoke test, not just a bundle check.

**Sprint 2 (next) — close the "silent failure" UX gap**
3. Scope and implement #206 (budget-exhaustion abstention synthesis). Suggested shape: deterministic/templated message (not another LLM call) summarizing attempted steps + exhaustion reason. Needs its own design pass per the wiki's own sizing note — don't try to land it as a quick patch.

**Sprint 3 (opportunistic) — decide on the determinism gap**
4. Make an explicit call on HS-236 (regex-based required-tool inference): either scope a narrow file-write-only version and file it, or formally close it as "not pursuing" so it stops recurring in health-sweep notes.

**Not batched (needs owner decision, not effort):** τ-bench environment bridge, Roadmap milestone tracker (#62) — these are program-management items, not code-level work; re-surface at the next Hot.md session-start review rather than scheduling as sprint work.

---

## Sampling note

This sweep read `gh issue list` (23 open issues, full titles), the full
`Running Issues Log.md` (~640 lines), and `Hot.md` in full. It did **not**
read every closed issue, every health-sweep register row in depth, or the
09-UNIFIED-PROGRAM / North Star specs. Two candidate items were spot-checked
against source (`run-pass.ts` for #206, `runtime-shim` files referenced by
#205's own issue body) — the rest of this list is not independently
re-verified beyond what's already documented at the cited locations. Treat
this as a fast high-signal pass, not an exhaustive audit.

---

## 2026-09-19 sweep (third pass)

Method: full open-GH-issue list (23, all titles/labels read), memory file
(`~/.claude/projects/.../memory/MEMORY.md`, 122 lines) read in full, targeted
grep/read against `wiki/Architecture/DEBT-REGISTER.md` entries and live
source for two memory claims. Did **not** re-read `Running Issues Log.md`,
`Hot.md`, or the Failure-Modes catalog in depth this pass (both prior sweeps
today already covered them in full/sampled).

### Result: no new sprint this pass

All 23 open GH issues were already either covered by the first two sweeps
today (#205, #59, #206) or are long-standing research/roadmap/provider-adapter
items (τ-bench gates, Cohere/Mistral adapters, phase trackers) already
correctly deprioritized as additive-nice-to-have, not broken/blocking.

Two memory claims were run down and found **STALE** — correcting them here
rather than filing anything:

| Claim (source) | GROUND check | Verdict |
|---|---|---|
| "Two live memory-consolidator services (unverified)" — MEMORY.md architecture note | `find packages -iname "*memory-consolidat*"` → exactly one production file, `packages/memory/src/services/memory-consolidator.ts` | **STALE** — memory note should be corrected/removed, not actioned |
| D-2026-07-30-I, DEBT-REGISTER: "`predictNumCtx` + `BUCKETS` designed but never wired" | `grep num_ctx` across `packages/llm-provider/src` shows demand-driven `num_ctx` IS wired end-to-end via `capability.recommendedNumCtx` / `local.ts` (different implementation path than the named `predictNumCtx`/`BUCKETS`, but the same gap is closed) | **STALE — superseded**, not an open gap; DEBT-REGISTER entry needs a status update, no GH issue needed |

No item scored high enough (or was ungrounded-but-real) to justify a new
sprint batch. Recommendation: next sweep should widen scope to closed-issue
history and the Failure-Modes catalog rather than re-scanning the same 23
open issues, which are now fully accounted for.

**Sampled out:** `wiki/Failure-Modes/00 FM Catalog.md`, `Running Issues
Log.md` re-read, closed GH issues, the 09-UNIFIED-PROGRAM spec.

## 2026-09-19 sweep (fourth pass — DISCOVER)

**New this pass:** first pass to run DISCOVER (fresh code checks) instead of only re-reading trackers. Ran `bun run build` (clean, 37/37), `bun test` (9428 pass/25 skip/4 todo/2 fail), and a TODO/FIXME/`as any`/`@ts-ignore` density check (deferred — DISCOVER's build+test results were higher-signal and consumed the time budget).

### Findings

| Item | Score (blast×freq×cost⁻¹) | Status | Link |
|---|---|---|---|
| North Star gate: 14 pinned scenarios now terminate at iter 1 instead of 2 vs the 2026-09-15 committed baseline | 3×3×2=18 | VERIFIED (reproduced via deterministic `test` provider, `gate:explain`) | #207 |
| `effect logger bridge` "status mode stays clean" test fails in full suite but passes in isolation (4/4) | 1×2×2=4 | VERIFIED as a real flake (test-isolation/ordering, not a code defect) — not filed, noted here only | — |
| WS-5b `as unknown as` cast-site ceiling (79 vs 78) | — | already known, see [[feedback_typecheck_vs_build]] / memory — not re-filed | (pre-existing) |

### Sprint 5 (this pass)

1. **#207** — North Star gate iteration-count regression. Score 18, highest of any finding across all 4 passes today. Needs a bisect across the 59 commits since the 2026-09-15 baseline (`c8b8b418`), starting with the entropy-scoring commits (`d43de304`, `6be81534`, `a07277fe`) since composite entropy feeds the termination decision — not yet confirmed as root cause, just the first place to look.

**Skipped/sampled-out:** TODO/FIXME/`as any` density grep (not run — build+test consumed the budget), `architecture-audit`-style dead-code/layer-violation scan, closed-GH-issue history beyond the two searches run for dedupe.

---

## 2026-10-15 sweep — harness-report-driven single-item triage

**Trigger:** "single highest leverage issue to fix" on top of the prior session's harness-improvement-loop diagnosis (Waves 0–7 merged; scoreboard `wiki/Research/Harness-Reports/2026-10-12-program-scoreboard.md` POST-W567).

**Sources read this pass:** `gh issue list --state open` (full, ~35 open) + `--state all --search` dedupe ×3; `wiki/Issues/Running Issues Log.md` (full); `wiki/Planning/Recommended-Enhancements.md` (this file, full); `wiki/Hot.md` (full, prior session); `wiki/Architecture/DEBT-REGISTER.md` (grepped for deliverable/contract/per-entity/#39 rows); `wiki/Failure-Modes/` (dir listing; catalog sampled via prior sweeps). **Sampled out:** full FM catalog re-read, closed-issue history, fresh `bun run build`/`bun test` DISCOVER (prior session's live-trace evidence + a deterministic no-LLM repro consumed the budget instead).

### GROUND

| Candidate | Check | Result |
|---|---|---|
| Contract compiler mints input files as deliverables | `derive-conditions.ts:298-327` read + live `bun -e deriveDeliverablePaths(S3-task)` → `["./sales-q1.txt","./sales-q2.txt","./report.md"]` + trace `post-w567/01M4YKC9…` replay (ledger `seq 135`, terminal prompt `seq 127`, verifier `seq 158`) | **VERIFIED** |
| Mid-loop completion-claim brake (terminate-arm fabrication iters 1–4, terminal verdict honest) | trace `post-w567/01M4YKD6…` llm-exchange contents vs `run-completed` abstain | **VERIFIED** (symptom); fix needs design care (over-block risk), scored lower |
| #241 numCtx override blind, #206 abstention synthesis, #213/#214/#217–222 | carried from prior sweeps, not re-grounded this pass | **UNVERIFIED (sampled out)** — not re-ranked here |

### DEDUPE
- `gh issue list --state all --search "deriveDeliverablePaths" / "artifact requirements input deliverable" / "contract inputs deliverables"` → zero matches. Not in this file's prior sections. No recorded defer decision. → **FILED as #251.**

### SCORE (blast × frequency × cost⁻¹, max 27)

| Item | Blast | Freq | Cost⁻¹ | Score | Status |
|---|---|---|---|---|---|
| **#251 contract inputs-as-deliverables** | 2 (all file tasks naming inputs) | 3 (every contract compile on that task shape) | 3 (one function + tests) | **18** | VERIFIED, filed this pass |
| Mid-loop completion-claim brake | 2 | 2 | 2 | 8 | VERIFIED symptom, needs design; not filed (follow-up candidate) |

### Sprint batch (capped)
1. **#251** — fix `deriveDeliverablePaths` admission (write-anchor only; forward read-verb veto); verify S3 N=5 0/2→5/5 + `rax:diagnose diff` + S1/S2 no-drift. Route via kernel-warden.

**Needs go/no-go (not filed):** mid-loop grounding brake — real but risks over-blocking grounded runs; needs its own design pass before issue-worthy scoping.

---

## 2026-10-16 sweep — post-#251 next-item triage + #241 execution

**Sources:** `gh issue list --state open` (full, ~32 open); #241 body re-read + code-grounded (`local.ts resolveOllamaNumCtx`, zero `explicitNumCtx` hits in reasoning//runtime src, guard at `head-truncation-guard.ts`).

### SCORE (blast × frequency × cost⁻¹)

| Item | Blast | Freq | Cost⁻¹ | Score | Status |
|---|---|---|---|---|---|
| **#241 guard blind under explicit numCtx** | 2 (override users' truncation guard) | 1 (explicit-override path only) | 2 (cross-seam, isolated) | **4** | VERIFIED, executed + closed this pass |
| Mid-loop completion-claim brake | 2 | 2 | 2 | 8 | VERIFIED symptom, needs design — deferred, not executed |
| #206 abstention synthesis | 2 | 3 | 2 | 12 | Carried, needs its own design pass — not executed (×0.5 executability → 6) |

Picked #241: highest shippable score. Higher raw scores both need design passes; #241 ships clean in budget.

### Executed (bundle `reasoning-numctx-guard-override`, plan `2026-10-16-numctx-guard-override.md`)
Kernel-warden (consumer) + runtime-warden (producer), parent-verified end-to-end. #241 closed.

---

## 2026-10-16 sweep — post-#241 next-item triage + #234 verify-and-close

**Sources:** `gh issue list --state open` (full, 35 open); bodies re-read for #235/#234/#240/#248; code-grounded #234 (`plan-execute.ts:769-786`, `blueprint.ts:617-622`, `strategies/budget/` layer) and #240 (`adaptive.ts:219` + `decompose.ts:118` ungated `gatewayComplete classify` — VERIFIED present but latent, zero baseline firings). DISCOVER-minimum: `as unknown as` raw grep now 99 src / 290 tests vs #214's claimed 80/265 — premise drifted, needs re-grounding before any execution bundle. **Sampled out:** full FM catalog re-read, closed-issue history, fresh `bun run build`.

### SCORE (blast × frequency × cost⁻¹)

| Item | Blast | Freq | Cost⁻¹ | Score | Status |
|---|---|---|---|---|---|
| **#234 retire budget gates** | 2 (plan-execute + blueprint paths) | 2 (budget-limited runs) | 3 (verify + close, no code) | **12** | VERIFIED, executed + closed this pass (premise-falsified) |
| #235 release.ts lock resync | 2 (every release breaks frozen-lockfile CI) | 1 (release-time only) | 3 (scripts/release.ts + CI) | 6 | Carried — next candidate |
| #206 abstention synthesis | 2 | 3 | 2 (×0.5 executability, needs design) | 6 eff. | Carried, needs design pass — not executed |
| #248 shared budget signal + watchdog reset | 2 | 2 | 1 (behavior changes needing pins) | 4 | Carried |
| #240 classify reliability skip | 1 (adaptive + decompose only) | 1 (latent, zero baseline firings) | 3 (mirror existing gate) | 3 | Carried — honest score is low, latent only |
| #214 cast ceiling | — | — | — | — | Premise drifted (99/290 vs 80/265); re-ground before bundling, not scored |

Picked #234: highest shippable score, fits budget, continues the #231 canonical-meter story.

### Executed (bundle `reasoning-retire-strategy-gates-verify`, plan `2026-10-16-retire-gates-verify.md`)
Parent-direct verification, no warden (no domain edits — team-ownership contract needs no warden when nothing is edited). Named tests 24/24 green, reasoning 3162/0. Removal premise falsified with current-code evidence (gates enforce direct-call spend the Arbitrator never sees; both already read the shared meter). #234 closed with file:line evidence; blocks a future wrongful deletion.

---

## 2026-10-16 sweep — #235 release lockfile resync executed

**Sources:** #235 body re-read + code-grounded (`scripts/release.ts` stamp block, no `bun install`; `bun.lock` 97 `workspace:` entries; CI `bun install --frozen-lockfile` at `publish.yml:95`, `ci.yml`, `docs.yml`, `eval.yml`, `regression-gate.yml`). RED: single-package version mismatch makes frozen-lockfile exit 1 ("lockfile had changes, but lockfile is frozen"). release-warden.md line 29 hard-refuses edits to scripts/release.ts → fix landed on main thread.

### SCORE (blast × frequency × cost⁻¹)

| Item | Blast | Freq | Cost⁻¹ | Score | Status |
|---|---|---|---|---|---|
| **#235 release.ts lock resync** | 2 (every release breaks frozen-lockfile CI) | 1 (release-time only) | 3 (scripts/release.ts + CI) | **6** | VERIFIED, executed + closed this pass |

Picked #235: highest shippable score after #251/#241/#234 closures.

### Executed (bundle `release-lockfile-resync`, plan `2026-10-16-release-lockfile-resync.md`)

Main-thread edit (release-warden refuses scripts/release.ts per its authority manifest). Added `bun install` + `git add bun.lock` after the version-stamp block (release.ts:280-286). End-to-end `bun scripts/release.ts 99.99.99 --no-publish` exit 0 (full build 38/38, lock resynced + staged); test mutation fully reverted, fix re-applied. Final: frozen-lockfile exit 0, build 38/38, typecheck 69/69, release:dry parses. #235 closed with file:line evidence.

**Remaining carried items all need design passes or are latent/low-score:** #206 abstention synthesis (needs design pass), #248 shared budget signal + watchdog reset (needs design pass), #240 classify reliability skip (latent, score 3), #214 cast ceiling (premise drifted, re-ground before bundling). No code-ready singleton remains above score ~3 without a design pass.

---

## 2026-10-16 sweep — #226 bounded-parallel deterministic test executed

**Sources:** #226 body re-read + code-grounded (`packages/tools/tests/bounded-parallel.test.ts:12,37,49` real setTimeout; `packages/tools/src/research/bounded-parallel.ts` index-based slots already order-guaranteeing).

### SCORE (blast × frequency × cost⁻¹)

| Item | Blast | Freq | Cost⁻¹ | Score | Status |
|---|---|---|---|---|---|
| **#226 bounded-parallel flaky test** | 1 (tools package test suite) | 3 (every CI tools run) | 3 (one test file, 4 lines) | **9** | VERIFIED, executed + closed this pass |

Picked #226: highest shippable score after #251/#241/#234/#235 closures.

### Executed (bundle `tools-bounded-parallel-deterministic`, plan `2026-10-16-bounded-parallel-deterministic.md`)

Parent-direct execution (packages/tools not in warden table). Replaced 4 wall-clock `setTimeout(r, N)` calls (N∈{5,10-50}) with deterministic `Promise.resolve()` microtask yield (`yieldOnce`). `boundedMap` implementation already order-guaranteeing via index-based slots; `active++` is synchronous so `maxActive` is deterministic (no implementation change needed). bounded-parallel.test.ts 4/4 green, typecheck 6/6 green, `setTimeout` count in test → 0, 0 new `as unknown as`. #226 closed with file:line evidence.

---

## 2026-10-16 sweep — #237 RunStartedEvent taskTruncated executed

**Sources:** #237 body re-read + code-grounded (`packages/trace/src/events.ts:88-95` RunStartedEvent lacks taskTruncated; `packages/trace/src/normalize.ts:47-64` AgentStarted drops raw.taskTruncated; `packages/core/src/services/event-bus.ts:427` AgentStarted.taskTruncated exists; `packages/trace/src/events.ts:103` RunCompletedEvent.outputTruncated is the exact precedent).

### SCORE (blast × frequency × cost⁻¹)

| Item | Blast | Freq | Cost⁻¹ | Score | Status |
|---|---|---|---|---|---|
| **#237 RunStartedEvent taskTruncated** | 2 (trace consumers / rax-diagnose forensics) | 3 (every >64KB task run) | 3 (one field + one normalize line + test) | **18** | VERIFIED, executed + closed this pass |

Picked #237: highest shippable score after #251/#241/#234/#235/#226 closures — and it outscores all remaining carried items.

### Executed (bundle `trace-run-started-tasktruncated`, plan `2026-10-16-trace-tasktruncated.md`)

Parent-direct execution (packages/trace not in warden table). Added `readonly taskTruncated?: boolean` to `RunStartedEvent` mirroring `RunCompletedEvent.outputTruncated`; normalize.ts AgentStarted case carries `raw.taskTruncated` via `...(raw.taskTruncated === true ? { taskTruncated: true } : {})`. New tests prove taskTruncated:true flows through and absent stays absent (historical traces byte-identical). trace suite 174/0 (baseline 172), typecheck green, 0 new `as unknown as`. #237 closed with file:line evidence.

---

## 2026-10-16 sweep — #248 watchdog think-reset executed (part 2)

**Sources:** #248 body re-read + code-grounded (`packages/compose/src/killswitches/watchdog.ts:16-41` resets timer only on after('act'); `packages/core/src/services/harness-types.ts:12-22` Phase includes `think`; `packages/core/src/services/harness-pipeline.ts:264-274` Harness `before`/`after` accept any Phase).

### SCORE (blast × frequency × cost⁻¹)

| Item | Blast | Freq | Cost⁻¹ | Score | Status |
|---|---|---|---|---|---|
| **#248 watchdog llm-exchange reset (part 2)** | 2 (every run with a watchdog + slow model) | 3 (every watchdog-protected run) | 3 (one line + test) | **18** | VERIFIED, executed + closed part 2 this pass |

Picked #248 part 2: highest shippable score after #251/#241/#234/#235/#226/#237 closures — and it directly prevents wrongful run termination on slow LLM calls.

### Executed (bundle `compose-watchdog-think-reset`, plan `2026-10-16-watchdog-think-reset.md`)

Parent-direct execution (packages/compose not in warden table). Added `harness.after('think', () => { lastProgress = Date.now(); })` to watchdog.ts after the existing `after('act')` reset. A slow-but-progressing LLM exchange during `think` no longer triggers a false watchdog abort at the next `before('think')` boundary — an LLM exchange is progress. New test proves `after('think')` reset prevents the false abort. compose suite 30/0 (baseline 29 + 1 new), typecheck green, 0 new `as unknown as`. #248 part 2 closed; part 1 (shared computeBudgetSignal cost-semantics collapse) remains open and needs its own design pass.

**Remaining carried items:**
- #206 abstention synthesis — **RESOLVED** (already implemented: `abstention-synthesis.ts` + wiring in `finalize-result.ts`, tests green)
- #214 cast ceiling — **RESOLVED** (ceilings pass: src CEILING=78, TESTS_CEILING=251 with rationale)
- #248 part 1 shared computeBudgetSignal — needs design pass, deferred
- #240 classify reliability skip — latent, score 3
- #206 design pass note in the old table is stale — the feature is already shipped

No code-ready singleton remains above score ~3 without a design pass.

## 2026-10-23 sweep — introspective probe (bonsai-2:27b self-report × trace cross-check)

**Sources this pass:** NEW probe methodology — `.agents/skills/harness-improvement-loop/scripts/introspective-probe.ts`: 6 friction-engineered tasks × bonsai-2:27b via Ollama, each followed by an out-of-harness structured interview (raw `/api/chat`, `format:json`, thinking ON with widened `num_predict`), cross-checked deterministically against trace events (denials/signals/verifier verdicts/terminatedBy). 7 runs total (1 interview lost to a probe-side parse bug, superseded). Reports: `wiki/Research/Harness-Reports/introspective-2026-10-24-02-*.json|.md` (filenames UTC). Exhaustive for the 6 designed tasks; single model tier (local); interview is the SUT model. Grounding: each item re-read at its cited file:line. GH dedupe: `gh issue list` open+search — zero collisions.

**SHIPPED during this sweep:** ollama thinking off-switch — `config.thinking:false` now sends `think:false` on capable models (was collapsed into param-omission, so server-side default thinking stayed on and the +6000 widening paid for a disabled feature). provider-warden, pilot log 2026-10-23; llm-provider 511/0, runtime thinking tests 42/0.

| id | item | score (B·F·C) | status | evidence / GH |
|---|---|---|---|---|
| I2 | `.withReasoning({maxIterations})` silently clamped to tier profile min (`reactive.ts:182-186`); builder default 10 is indistinguishable from explicit 10 → local-tier runs get 8 and RI early-stops against 8 ("iter=7, max=8" trace seq 178, run 01M5NVA1) | **18** = 3·3·2 | VERIFIED | 2/6 runs truncated early vs dev-config |
| I5 | recovery-steering nudge (`runner-helpers/recovery-steering.ts:48`) advises an alternate *tool* that cannot fix a blocked write ("file-write failed → try file-read"); confused 3/6 models | **18** = 2·3·3 | VERIFIED | signals origin loop/iterate-pass.ts:710; confused_by ×3 |
| I7 | shell-execute policy denials emit `tool-call-end ok=true` with `{executed:false}` payload — invisible to ok-based diagnostics (probe extractor missed 5/7 denials until patched) | **18** = 2·3·3 | VERIFIED | run 01M5NVA1 tool-call-end lines |
| I4 | terminal-gate rejection reason never reaches the agent nor a clean result field — verification fired in 4/6 runs with zero model self-awareness (blind-spot); == the skill's deferred "verifier-driven retry loop" (highest-leverage recovery move) | 12 = 3·2·2 | VERIFIED | blindSpot tally ×4 |
| I8 | `file-write` success message omits the resolved absolute path → "✓ Written to ./note.txt" while the model meant another dir; false-deliverable confidence (dishonest-success vector) | 12 = 2·2·3 | VERIFIED | f-allowlist-nohint confused_by |
| I9 | allowlist no-hint gaps: `sha256sum`/`base64`/`stat` neither allowlisted nor opt-in (denial names no alternative); `cd` denied by first-word policy; `rm` blocked with no delete-tool equivalent — model called the task "impossible" | 12 = 2·3·2 | VERIFIED | f-blocked-rm, f-allowlist-nohint denials |
| I1 | sandbox split-brain: file tools' working root = repo cwd vs shell sandbox = `/tmp/rax-sandbox-<uuid>` — no absolute path valid for both, cross-tool handoff broken. Asymmetry is *deliberate* blast-radius design (shell can't touch repo; file tools can) → unification is a go/no-go, not a bug-wipe | 9 = 3·3·1 | VERIFIED, **needs go/no-go** | 6/6 runs; 5/6 one-asks; run-completed.error deliberation dump |
| I3 | double terminal gate: gate PASSES (10 checks, seq 183), post-early-stop re-verify FAILS on `action-success`+tier1 (seq 204) → run flips to failure though the deliverable computed correctly (1048576/500500 written); `run-completed.error` carries a raw first-person deliberation dump instead of the gate's reason | 9 = 3·3·1 | VERIFIED-PARTIAL (symptom 4/6, mechanism localized to finalize seam, root-cause pass needed) | run 01M5NVA1 seq 183/204/207 |
| I6 | **SHIPPED 2026-10-27** (nudge now offers "different tool/args" instead of forcing final-answer) per-tool budget nudge (`act/guard.ts:419`) "Stop repeating this tool. Use final-answer" fires at 2 calls while every other tool is denial-blocked → forced premature finalize (contributor to I3's harness_synthesis flips) | 8 = 2·2·2 | VERIFIED | f-allowlist-optin v2 interview |
| I11 | **SHIPPED 2026-10-27** (3 entries from /api/show) `bonsai-2:27b`, `qwen3.8:27b`, `gemma4:26b` absent from `STATIC_CAPABILITIES` → bench preflight refuses to score freshly-pulled local models | 6 = 1·2·3 | VERIFIED | capability.ts grep; /api/show shows real values available |
| I13 | **Model-schema vs healer name mismatch for namespaced tools**: MCP names are `sanitizeToolName`d for the provider (`umami/get_website_stats` → `umami_get_website_stats` — provider function-name regexes forbid `/`), but `resolveToolName` (`native-fc-strategy.ts`) has no `_`→`/` candidate and its last-token suffix heuristic aborts on shared last tokens — umami ships BOTH `get_website_stats` and `get_event_stats`. Reproduced exactly: correct sanitized call → "Tool call used unavailable name(s)... Use exact tool names from Available Tools" — the hint demands a slash name the model cannot emit → loop until max_iterations. | 12 = 2·2·3 | VERIFIED (repro 2026-10-23) | `native-fc-strategy.ts:504-545`; repro: underscore call + `get_event_stats` sibling → thinking-hint dead loop |
| I10 | head-truncation-guard "shrank tool surface" can drop the only deliverable-capable tool (file-write) under context pressure | 4 = 2·1·2 | VERIFIED (1/6, pressure-gated) | f-context-pressure transcript |

**Sprint batches (sorted by score, capped):**
- **Sprint A — quick wins (SHIPPED 2026-10-24 via kernel-warden + tools-warden dispatches):** I2 (explicit-vs-default cap flag + clamp signal), I5 (failure→actionable-remedy mapping), I7 (denials emit ok=false / dedicated `policy-denied` event), I8 (resolved path in success message), I9 (hint text + deliberate `cd`/delete-tool decisions), I13 (token-sequence name resolution in the FC healer). All isolated, ≤2 files each, no lift-gate (bug-class, not new mechanisms).
- **Sprint A SHIPPED 2026-10-24:** commits 2b46fe96a (tools: I13/I7/I8/I9, 1273/0), d05c1c127 (reasoning+runtime: I2/I5, 3222/0 + 1811/1 pre-existing). I7 derivation also surfaces failed SubAgentResult delegations as failed observations (intentional, suites green). Carried: I8 kernel-side normalizeObservation basename re-truncation (tool-execution.ts:357-368) awaits a kernel owner; `find -delete` reason still points file-write (same dishonest-pointer class).
- **Sprint B — correctness + recovery:** I4 (verifier-driven retry loop — NEW default-on mechanism ⇒ ablation-warden lift gate per contract), I3 (root-cause double-gate flip + stop thought-dump leaking to `result.error`), I1 (design spec for shared scratch root — needs owner go/no-go on the security asymmetry), I6, I11.

**Needs go/no-go:** I1 (unifying roots widens shell blast radius into the repo; the split is currently sanctioned by shell-execution.ts:20-24 comments). I4 is sanctioned by the skill's deferred list but flips a default-on behavior gate.

---

## 2026-10-25 sweep — Signal consumption edge (root-cause closure)

**Sources this pass:** introspective probe (2026-10-24) + events.ts schema audit + end-to-end probe run (2026-10-25). The signal consumption edge closes the "emission-only telemetry" blind spot: injected signals that never reached the model's prompt are now mechanically detectable (signal-unrendered bucket) instead of relying on agent self-report.

### Shipped (2026-10-25)

| # | Item | Commits | Status |
|---|---|---|---|
| SCE-1 | Trace schema: signalId on harness-signal-injected + SignalRendered + SignalEffect + run-completed tally | 1023730e3 | SHIPPED |
| SCE-2 | Kernel signal ledger (pure, immutable, crash-resume) | e6bef250a | SHIPPED |
| SCE-3 | Emit-side ids/targets at 7 sites + render stamps + effect classifier | 354a82d20 | SHIPPED |
| SCE-4 | Run-completed tally propagation (extraMetadata -> extensions -> run-finalize) | fb84f7294 | SHIPPED |
| SCE-5 | RI projection signalStats + diagnose signal-gap-detector + probe crossCheck | e12817b6a | SHIPPED |
| SCE-6 | Ledger persistence fix across think early-returns | bedeaf288 | SHIPPED (partial) |
| SCE-7 | Ratchet ceiling bumps + docs/changeset/pilot-log | d49ae89e8, 26305801a | SHIPPED |

### Pending improvements (P0-P5)

| Priority | Item | Blast | Freq | Cost | Score | Evidence |
|---|---|---|---|---|---|---|
| P0 | Ledger persistence across passes — only last-opened signal survives; early-return paths in think.ts lose ledger. Fix: store on meta channel or closure-level accumulator in runKernel. | 3 | 3 | 2 | 18 | debug: THINK-ENTRY shows ledger reset between passes; tally opened=1 instead of 3 |
| P1 | Move effect classification to act-time (act.ts) instead of next-think start. Prevents unobserved from termination; uses single act's tool, not full step list. | 3 | 2 | 2 | 12 | signal-effect events only fire for signals rendered before a following act |
| P2 | **SHIPPED 2026-10-27 (post-render step slice)** Target-aware classifier — classify against act immediately following render (by step index), not tail of full step list. | 2 | 2 | 2 | 8 | classifier currently uses lastObservedTool (tail) which may be from a later unrelated act |
| P3 | Unified render detection for all signal types — track harness_signal-step riders (stall nudge) via content-hash matching in composed prompt. | 2 | 2 | 3 | 12 | stall-deliverable nudge is observe-only (no ledger tracking) |
| P4 | Wire 4 observe-only sites (text-parse shadow/failure, head-truncation, classifier-skip) into ledger as "informational" class. | 2 | 1 | 2 | 4 | these sites get ids but no ledger entry |
| P5 | Feed signal effectiveness into RI calibration — suppress ineffective steers per model. | 3 | 3 | 3 | 27 | sig-3-1 "ignored" in probe run; I5 steer confused 3/6 models |

### Missing trace signals (future work)

| Signal | Gap | Value |
|---|---|---|
| context-pressure | head-truncation drops tools silently; no tracking of which tools dropped or whether run suffered | High — I10 queue item |
| tool-result-compression | compressToolResult truncates; no tracking of bytes lost or model awareness | Medium |
| retry-after-failure | retry is just another tool-call-start; no link to original failure | Medium |
| abstention-cause | terminatedBy="abstained" but trigger (budget/verifier/max-iter/model) not distinguished | High — I3 queue item |
| strategy-switch-effectiveness | strategy-switched has from/to/reason but no "did it help" follow-up | Medium |
| cache-effectiveness | semantic cache hits/misses not tracked at trace level | Low |
| model-refusal | model safety refusal indistinguishable from abstention/empty | Medium |
| iteration-budget-burn | per-iteration token/cost burn rate not tracked (only totals) | Medium |

### Lessons learned

1. The harness has a third failure class (communication integrity) invisible to traces alone: signals emitted but never rendered. The `signal-unrendered` blind-spot bucket is the first mechanistic detector.
2. Self-report has a structural ceiling at ~80% (mention rate). The 19% gap is exactly the unrendered + verification blind spots. Any evaluation relying solely on agent self-report systematically underestimates communication failures.
3. State threading is the silent killer of instrumentation: `signalLedger` was "carried on KernelState" but early-return paths (stream.state, dispatched.state, arbitrateAndApply results) returned different state objects that dropped mutations. Auditing all return paths must be part of every new-state-field PR.
4. The signal replaces discovery; the interview replaces explanation. The signal is 100x cheaper and runs on every real run. The interview remains the explanation layer.
5. "Ignored" is more informative than "confused": sig-3-1 "ignored" means the model rendered the steer and acted on something else — no interview needed to detect, but interview needed to explain why.

---

## 2026-11-08 sweep — token accounting follow-through (`surface-high-leverage-work`)

**Sources this pass:** the token-split streaming work shipped in `c3f321519` (plan: `wiki/Planning/Implementation-Plans/2026-11-07-token-usage-streaming-visualization.md`), re-read at the cited file:line: `packages/ui-core/src/state/token-usage.ts`, `packages/core/src/types/events/core-events.ts:130-180`, `packages/reasoning/src/kernel/utils/diagnostics.ts:756,796-820`, `packages/runtime/src/types.ts:177`, `packages/runtime/src/runtime-logger-tap-layer.ts:86`, `packages/llm-provider/src/providers/{anthropic,openai}.ts`, `packages/ui-core/src/state/{sub-agent-fold,run-machine}.ts`, `apps/cortex/server/services/chat-session-service.ts:732-739`, `apps/cortex/server/db/chat-queries.ts`, `apps/cortex/ui/src/lib/{stores/{chat-stream,run-store,trace-store},chat-token-usage.ts,components/{ChatTokenUsage,ChatContextMeter,ContextGauge}.svelte}`. Scoring is Blast × Freq × Cost (1-3 each), same as prior sweeps. GH dedupe: `gh issue list` open + `search token OR usage OR cost OR context` returned zero collisions (#297 is stream cancellation for A2Agent, unrelated).

**Already logged in the shipped plan, do not re-file:** cache segment inside the per-call strip, direct-path streaming (no kernel), historical split backfill for pre-migration turns.

| id | item | score (B·F·C) | status | evidence |
|---|---|---|---|---|
| TU-1 | **Billed vs raw tokens are conflated.** `LLMRequestCompleted.billedTokens` is computed and emitted (`diagnostics.ts:756`, schema `runtime/src/types.ts:177`, fallback `runtime-logger-tap-layer.ts:86`) but never projected into `TokenUsage` or the UI. Anthropic reports cache-inclusive `inputTokens` (`anthropic.ts:463`) while `calculateCost` subtracts the cache pools back out, so the headline token number is not the number the lift gate's token leg scores. | **12** = 3·2·2 | **SHIPPED** | projected onto `TokenUsage`/`CallUsage`/`TurnUsage`; Cortex shows `billed` per turn, per call tip, and in the Inspector |
| TU-2 | **Reasoning tokens were invisible.** OpenAI adapter parsed only `prompt_tokens_details.cached_tokens`; `completion_tokens_details.reasoning_tokens` appeared nowhere. **Premise correction found during implementation:** OpenAI's `completion_tokens` already INCLUDES reasoning, so totals were not understated; the real gap was that the thinking share could not be shown at all. | **8** = 2·2·2 (was scored 12 on the wrong premise) | **SHIPPED** | parsed in `openai.ts` + `litellm.ts` (complete and stream), carried as `reasoningTokens`, always documented and rendered as a subset |
| TU-3 | **Cancelled/errored turns erase their spend.** `chat-session-service.ts:732-739` returns on abort and persists nothing, so a cancelled 40s turn moves neither the session total nor the wheel. The DB schema already has `tokens_in`/`tokens_out` and the session summary is a `SUM`, so a partial row would flow through unchanged. | **12** = 3·2·2 | **SHIPPED** | `incomplete` column + accumulation from `TokenUsage`; partial reply, tokens and cost persist; empty incomplete replies are excluded from model history |
| TU-4 | **Orchestrated sessions under-report.** Sub-agent `tokens`/`cost` exist (`sub-agent-fold.ts:33`, `run-machine.ts:92,99`) and stay inside child blocks by explicit prior decision, but the session Context panel shows no separate sub-agent row, so a delegating chat appears far cheaper than it was. Fix is a distinct row/toggle, not a parent rollup. | **12** = 3·2·2 | **SHIPPED** | `subAgentSpend()` in `chat-session-context.ts`; separate "Sub-agent tokens"/"Sub-agent cost" rows; never rolled into session totals |
| TU-5 | **Run view and trace frames are total-only.** `run-store.ts:119-198` accumulates `tokensUsed` alone; `trace-store.ts:121-130` carries total + duration but no halves, even though `LLMRequestCompleted` now has `tokensIn`/`tokensOut`. The run Inspector therefore cannot show the split the chat panel just gained. | **12** = 2·3·2 | **SHIPPED** | `RunVitals` + `CortexTraceFrame` carry split + billed + reasoning; VitalsStrip tooltip |
| TU-6 | **Per-call throughput is unused.** `CallUsage.durationMs` is already on every streamed call (`token-usage.ts:63`) and `ChatTokenUsage` never renders it. A tok/s figure per bar is free data and the cheapest way to explain a slow turn. | **6** = 2·3·1 | **SHIPPED** | `callThroughput()` (50ms floor); per-bar `tok/s` in strip tooltip |
| TU-7 | **Level threshold drift (50 vs 45).** `chat-stream.ts:217` sets `medium` at `>=50`; core `emitContextPressure` (`diagnostics.ts:801-807`) and `ContextGauge.svelte:66` both use `>=45`. A chat between 45% and 49% shows "low" while the run gauge says "medium" for the same utilization. | **4** = 2·2·1 | **SHIPPED** | `chat-stream.ts` now uses 45; pinned by a live-context test |
| TU-8 | **Estimate bias on non-Latin text.** The live `~` estimate used a ~4 chars/token divisor; CJK is closer to 1-1.5, so the output estimate understated until the provider reported and then jumped. Script-aware estimator (`estimateTokens`) keeps the pre-report number honest. | **4** = 2·1·2 | **SHIPPED** | `estimateTokens` in `ui-core/state/token-usage.ts` (CJK 1.5, other 3, latin 4); `chat-stream` + `chat-session-context` use it; `charsToTokens` stays the latin baseline |
| TU-9 | **One store write per delta.** The polish pass cut three updates to one, but at high tok/s every delta still re-renders the panel subtree. rAF-coalescing pending text into one write per frame would cut renders ~5-10x with no visual change. | **6** = 2·3·1 | **SHIPPED** | `scheduleApply`/`flushPending` in `chat-stream.ts`; trace folded per delta, store write coalesced per rAF frame |

**Sprint batches (sorted by score, capped):**
- **Sprint 1 — accounting honesty (SHIPPED 2026-11-08):** TU-1, TU-2, TU-3, TU-7. Implemented TDD-first; `core` + `llm-provider` + `reasoning` + `runtime` + `ui-core` + Cortex touched, no new default-on mechanism, no lift gate. Verification: `bun run typecheck` 70/70, `repo verify` green on core / llm-provider / reasoning / runtime / ui-core, Cortex server 632 pass, Cortex UI 390 pass, `svelte-check` 0 errors, `repo check --all` 35/35. Changeset `.changeset/token-accounting-honesty.md`.
- **Sprint 2 — coverage (SHIPPED 2026-11-08):** TU-4, TU-5, TU-6. Separate sub-agent row (never a rollup), run view + trace frames now carry split/billed/reasoning, per-call tok/s. Also landed TU-8 (script-aware estimator) ahead of schedule per user request for standards-compliant estimation.
- **Sprint 3 — polish (SHIPPED 2026-11-08):** TU-9. TextDelta store writes are now coalesced into one apply per animation frame (rAF, with a synchronous fallback for tests/SSR); trace is still folded per delta so state stays current, but the Svelte store update (and the re-render it triggers) happens at most once per frame. TU-8 shipped in Sprint 2.
- **Cleanup pass (2026-11-10):** shared `formatTokenCount`, `barTitle`, `contextMeterOf` (ChatPanel meter slice) and a typed `metaNumber` reader; `contextLevel` added to ui-core, not yet consumed by Cortex (blocked on its `ui-core/src/index.ts` export); `ContextGauge.svelte` still carries its own 90/75/45 ladder.
- **Cortex chat UX fixes (2026-11-10, cortex-warden):** composer no longer disabled during a run (Enter queues, `chat-queue.ts`); overwritten drafts stash behind Restore (`chat-draft.ts`); compaction summaries use the six-section contract, a bounded transcript, and a persisted post-compaction context estimate (tokens only when the window is unknown). Live browser check of queue and compaction NOT done: the stack shared `.cortex/cortex.db` with another running Cortex on :4321. Verify before release.
- **Cortex follow-up:** the compaction window is the last windowed reading on the session, so a model switch mid-session can mis-state the percentage until the next reply. Carry the window on the session config, not on turn readings.

**Needs go/no-go:**
- TU-1: RESOLVED as recommended — raw stays the headline, `billed` renders as a secondary value per turn, in the per-call tooltip, and in the Inspector Context tab.
- TU-3: RESOLVED as recommended — cancelled/errored turns persist their partial reply, spent tokens and cost with `incomplete: true`; they count toward session spend but an empty incomplete reply never becomes model-visible history.
- TU-4: still open. Must not violate the ratified "parent/session totals exclude sub-agents" decision. Recommendation is a separate row, never a rollup.

## 2026-11-17 sweep — neglected high-leverage work (outside Cortex + docs sessions)

**Scope:** excludes Cortex (`apps/cortex/**`) and docs (`apps/docs/**`), which have active sessions. Also excludes the 2026-11-16 active specs (always-on gateway primitives, plan-execute posture, planning unification), assumed in flight.

**Sources read:** `bun run repo status` (exhaustive), open GH issues (17, exhaustive), `wiki/Hot.md` (exhaustive), `09-UNIFIED-PROGRAM.md` §7-8 (exhaustive), `2026-11-12-open-owner-decisions.md` (exhaustive), `2026-11-04-architecture-convergence-program.md` Phase 5/6 + Progress (exhaustive), DEBT-REGISTER (headers + open entries sampled), FM catalog (header grep only, sampled), Running Issues Log (headers only, sampled), Design-Specs 2026-11-1x (intros only). DISCOVER: `bun run typecheck` 70/70 green, 0 errors. Full `bun test` NOT run (13.6k tests, shared Ollama/dirty tree from parallel sessions); test baseline is **UNVERIFIED**.

| ID | Item | Score (B·F·C) | Status | Evidence |
|---|---|---|---|---|
| REL | **Release lag.** 472 commits and 394 changesets on `dev` since v0.18.0 (2026-11-07), including the 2026-11-12 security fixes (shell sed/awk/find bypass, IPv6 SSRF forms, channels fail-closed). npm users run the vulnerable build. | **18** = 3·3·2 | VERIFIED | `git rev-list --count v0.18.0..dev` = 472; `ls .changeset/*.md` = 394; `origin/main` = `557671384` (2026-11-07) |
| GATE | **Default-on mechanisms without ablation.** To-do wrap-up turn (`7d273d564`, one extra model call) and learned calibration after 5 runs ship default-on with no lift evidence, against 09 §2 law. Hot lists three more pending ablations. | **18** = 3·3·2 | VERIFIED (commit present; no ablation commit found in `git log --grep=ablat` since 11-11) | `wiki/Decisions/2026-11-12-open-owner-decisions.md` §4 |
| ABST | **Q&A answers mislabelled `abstained`.** `gateFires` has no carve-out for runs with zero tools visible/required, so a plain prose answer delivered via a harness-forced terminal becomes `abstained`. | **12** = 2·2·3 | VERIFIED | `packages/reasoning/src/kernel/capabilities/sense/finalize-result.ts:565-569`; DEBT D-2026-10-29-ABSTAINED-OVERBROAD |
| WIP | **20 active plans vs 09 §8 "WIP = 1".** Plan status is self-declared; completed plans stay `active`, so every agent session routes through stale state. | **12** = 2·2·3 | VERIFIED | `bun run repo status`: "20 active (exact), 3 proposed" |
| PROF | **Tier profiles (09 §7 Step 4 / convergence Phase 5) not started.** `HarnessProfile` is five capability booleans with no model-tier dimension. Steps 1-3 (one loop, terminal, tool boundary) are done, so this is now unblocked; it is the program's stated axis and the "tier profile" plugin extension point depends on it. | **9** = 3·3·1 | VERIFIED | `packages/runtime/src/capabilities/profile.ts:42-47`; convergence program Progress table |
| MCP | **RA agent as an MCP server (W7).** Only the client exists; no way to expose an agent to Claude Code, Cursor or other MCP hosts. Distribution and integration capability. | **8** = 2·2·2 | VERIFIED (absent) | `packages/tools/src/mcp/` = client, auth, registry, read-only classification only |
| B6 | Transient-fault recovery policy (Phase 5). `recoveryFor` + `retry.ts` + `think-call-recovery.ts` exist; whether one typed gateway policy covers every call site is not checked. | — | UNVERIFIED (sampled out) | `packages/llm-provider/src/error-class.ts:212` |
| EVID | τ-bench / long-horizon evidence (#48, #49, 0e caps never hit). | **4** = 2·2·1 | VERIFIED (issues open) | GH #48, #49 |

**Needs go/no-go (prior decisions exist):**
- GATE: owner decision §4 is open; options are benchmark spend or flip to opt-in until measured. Recommend opt-in now, ablate after (09 §2).
- ABST: DEBT marks it a policy decision. Recommend skip the zero-evidence arm when no tools were visible or required; keep the give-up-phrasing arm.
- PROF: per-tier default changes go through ablation-warden by plan rule.

**Sprints:**
- **Sprint 1 — ship and stay honest:** REL (release-warden, once parallel sessions reach a commit point), GATE (flip opt-in), ABST (kernel-warden, small), WIP (archive completed plans).
- **Sprint 2 — the program axis:** PROF design + first tier profile behind ablation; audit B6 alongside since Phase 5 bundles them.
- **Sprint 3 — reach:** MCP server package (expose `agent.run` as an MCP tool, streaming progress as notifications).

No GH issues filed this pass (pending owner confirmation).

## 2026-11-20 sweep — one concept, three homes (CLI · Cortex · builder)

Focus (owner): gaps shaped like MCP OAuth, where the CLI, Cortex and builder code each hold their own copy of a concept and nothing links them. Sources: code grep of apps/cli, apps/cortex/server, packages/runtime and packages/tools (targeted, not exhaustive); open GH issues (titles only); this session's findings. DISCOVER (health sweep / architecture audit) was not run this pass. Score = blast × frequency × inverse cost (1–3 each).

| # | Gap | Evidence | Score | State |
|---|---|---|---|---|
| A | MCP servers + OAuth live in three places: `rax run` reads `.rax/mcp.json` from cwd (`apps/cli/src/commands/run.ts:161`), Cortex keeps `cortex_mcp_servers` in its DB, code uses `.withMCP`; a login is used only when `config.auth` is set (`packages/tools/src/mcp/mcp-client.ts:549`) | VERIFIED | 27 | done on dev, unreleased (2026-11-30): tools login API + stored-login reuse (`auth: false` opts out), `rax mcp` on the API, Cortex sign-in + one connect builder (6ccaf3dd3). Open: Cortex sign-in docs, `cli.md` status example, CLI's unused MCP SDK dependency |
| B | Portable agent file. The framework has `ReactiveAgents.fromConfig/fromJSON`, `agentConfigToJSON` (`packages/runtime/src/index.ts:229-238`), but `rax run` takes no agent file (only `--mcp-config`), and Cortex's JSON export is "the Lab's import envelope" (`AgentExportModal.svelte:5`), not the framework `AgentConfig`. A Cortex-designed agent cannot run from the CLI/CI/a server without exporting TypeScript | VERIFIED | 27 | open |
| C | Provider keys: Cortex seals keys in `provider-keys.json` beside its DB (`apps/cortex/server/services/provider-key-store.ts`); the CLI and code read env/.env only. A key saved in Cortex is invisible to `rax run` and to code | VERIFIED | 18 | open |
| D | Cortex state is per-cwd: default `dbPath: ".cortex/cortex.db"` (`apps/cortex/server/types.ts:33`), and `rax cortex` passes none (`apps/cli/src/commands/cortex.ts:122`), so starting it from another folder shows a different desk, keys, MCP servers and agents | VERIFIED | 12 | open, needs go/no-go (per-project vs per-user is a product call) |
| E | Run history from code: runs without `.withCortex()` never reach Cortex; durable records sit at `~/.reactive-agents/<agentId>/runs.db` and traces are read by `rax-diagnose`, but Cortex cannot open either | UNVERIFIED (sampled out) | — | — |

Needs go/no-go: D (one user-level home `~/.reactive-agents/` for Cortex state, keys and MCP, vs per-project `.cortex/`).

Sprints:
- **Sprint 1 — one user home:** A (finish), C (user-level key store shared by CLI, Cortex and an opt-in builder hook, OS keychain where available), D decision.
- **Sprint 2 — agents travel:** B: Cortex exports/imports framework `AgentConfig` JSON; `rax run --agent agent.json` and `rax serve --agent`; round-trip test Cortex ⇄ JSON ⇄ builder.
- **Sprint 3 — see every run:** E grounded first, then Cortex opens local durable runs and trace files.

No GH issues filed this pass (pending owner go-ahead).

## 2026-11-30 sweep — ecosystem standards and adoption leverage

Focus (owner): what to support to stay current (WebMCP, a docs MCP server for coding agents, others), favouring gaps that unlock users, help adoption and carve the Reactive Agents niche.

**Sources:**
- Web searches, 2026-11-30: WebMCP status, docs MCP servers, MCP spec 2026-07-28, AG-UI/A2UI, Mastra 2026, Agent Skills governance, agent pain-point studies. These are secondary sources unless the source is named, and they were not checked against primary specs.
- Repo grep for each standard.
- `npm view @modelcontextprotocol/sdk`.

DISCOVER was not run. Score = blast × frequency × inverse cost (1–3 each).

**What Reactive Agents already has:**
- `llms.txt` / `llms-full.txt` plus a markdown twin per page (`starlight-llms-txt`, `apps/docs/src/agent-docs/llms-entry.ts`).
- 24 consumer skills under `/.well-known/agent-skills/`.
- An `AGENTS.md` template in `create-reactive-agent`.
- An MCP client with OAuth.
- `serveA2A()`.
- A skill registry that reads `SKILL.md` (`packages/reactive-intelligence/src/skills/`).
- `rax eval gate` (`apps/cli/src/commands/eval-gate.ts`).

| # | Gap | Evidence | Score | State |
|---|---|---|---|---|
| F | **Docs MCP server for coding agents.** Claude Code, Cursor and Codex users build with Reactive Agents through their agent, and today it learns the framework only from training data or a pasted `llms.txt`. Peers ship this: Mastra's docs MCP server (changelog 2026-03-23), Microsoft Learn MCP; Context7 is the generic option with a cut free tier. We already own the content (md twins, skills, examples); missing are an MCP server over it (search docs, get page, list/get skill, get example, builder API lookup) pinned to the installed version, and `create-reactive-agent` wiring it into `.mcp.json` / `AGENTS.md` | VERIFIED (no server in repo) | 27 | open |
| G | **Agent as an MCP server.** Every Reactive Agents agent callable from Claude Desktop, Cursor, Codex and any MCP host. A full plan exists (`wiki/Planning/Implementation-Plans/2026-09-16-agent-as-mcp-server.md`: `@reactive-agents/mcp-server`, stdio + streamable HTTP, OAuth resource-server tier), but no package or `serveMCP` exists. Pairs with #299: `rax serve --agent x.agent.json --protocol mcp` | VERIFIED (plan unbuilt) | 18 | open |
| H | **MCP spec 2026-07-28** (stateless core, Tasks and MCP Apps extensions, multi-round-trip elicitation). The official TS SDK latest is 1.32.2 (2026-10-23) and its newest protocol is `2025-11-25`, so it is blocked upstream. Upgrade as soon as the SDK ships it. MCP Apps would later let a run view or receipt render inside Claude/ChatGPT | VERIFIED (SDK) | watch | blocked upstream |
| I | **AG-UI adapter** over `RunHandle` stream events, so CopilotKit and other AG-UI frontends (and A2UI, which rides on AG-UI) drive Reactive Agents agents. Oracle Agent Spec pairs with AG-UI/A2UI, which fits #299. 08 rates UI bindings as commodity, so this is an adapter, not a product bet | UNVERIFIED (event mapping not checked) | 8 | open |
| J | **WebMCP** (`document.modelContext`, formerly `navigator.modelContext`). A W3C Community Group draft; Chrome origin trial only; the API was renamed mid-2026. Reactive Agents agents run server-side, so consuming WebMCP needs a browser. Low leverage now | sources disagree on dates | 2 | watch |
| K | **Adoption story for evals.** Community studies name evaluation as the top gap (27-company survey: 70% test as a side task), then production blindness, cost overruns and governance. Reactive Agents already has `rax eval gate`, budgets, receipts and Cortex; the docs funnel does not lead with them | VERIFIED (features exist) | — | docs/positioning, not a feature |

| L | **Reactive Agents in `ollama launch`.** Ollama 0.40's launcher lists coding agents (Claude Code, OpenCode, Codex, Copilot CLI, "More..."), each started with an Ollama model (`ollama launch <integration> --model X`, `--config` to configure only). Ollama users run small local models, which is exactly where the Reactive Agents harness claims its edge (reliability on any model). Prerequisites: (1) a polished interactive harness, since `rax playground` is a REPL, not a product-grade TUI; (2) one-command install (npm global, or the `rax build` single binary from #299 step E3); (3) a stable launch contract (`rax <interactive> --provider ollama --model X`, config written to a known place); (4) a measured local-model reliability claim to pitch; (5) an upstream PR to ollama/ollama adding the integration, which is an outreach ask. How Ollama adds integrations is not documented in the sources found | VERIFIED (launcher exists; our side missing) | goal | owner goal 2026-11-30 |

**Owner rulings 2026-11-30:**
- F: start now. dx-warden owns `packages/docs-mcp/**` (`70e3aff72`).
- G: restart after #299. Existing infrastructure is only the plan (`2026-09-16-agent-as-mcp-server.md`, revised 2026-09-17), the `serveA2A()` precedent it builds on, stdio test MCP servers in `packages/runtime/tests/fixtures/` and the OAuth test fixtures under `packages/tools/tests/mcp/oauth/`. No package, `serveMCP`, `McpServer` use or `--protocol mcp` exists in source (searched 2026-11-30).
- L: long-term goal.

**Needs go/no-go:**
- G was planned and deliberately sequenced on 2026-09-17; restart approved 2026-11-30, after #299.
- J is a watch item, not a build item.

**Sprints:**
- **Sprint A — coding agents build with Reactive Agents:** F (docs MCP server, version-pinned, offline-capable; scaffold wiring; listed in MCP registries).
- **Sprint B — Reactive Agents agents inside every MCP host:** G, after #299 lands, so an agent file serves over MCP.
- **Watch:** H (upgrade the day the SDK ships 2026-07-28), J.
- **Later:** I (AG-UI adapter); MCP Apps once H lands.
