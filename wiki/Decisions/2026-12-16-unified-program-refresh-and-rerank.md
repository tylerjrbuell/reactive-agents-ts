---
type: decision
status: accepted
created: 2026-12-16
tags: [decision, unified-program, ratification, ranking, comparator, owner-ruling]
---

# Unified program refresh and re-rank (amendment to 09)

**Decided by the owner, 2026-12-16 (item 31).** Ratification event for an amendment to [[../Architecture/Specs/09-UNIFIED-PROGRAM|09]] §4, §6, §7 and §4's kernel-overhead note. Per 09 §9, a change to 09 needs a decision doc.

## Context
- 09's §4 "Verified state" was dated 2026-08-12. It still named v0.14.0 as released and carried a harness-overhead figure (+141% tokens) whose comparator no longer exists.
- Since the v0.21.0 tag, 30 PRs merged to `dev` (Trains 1-3), none released. 14 changesets are pending.
- 09 §6 items 6.2, 6.3, 6.4, 6.9 and 6.10 were last checked in August or September. Several had moved.
- 09 §4 left one question to the owner: build a raw-API comparator for kernel overhead, or accept "reasoning extras off" as the floor.

## Ruling
1. **§4 is refreshed to verified state (2026-12-16, `origin/dev` at `db01740e7`).** The 2026-08-12 table is kept as dated history (§4.1), with superseded rows marked. +141% is not cited as current.
2. **Trains 1-3 are recorded as landed** (§4.2), mapped by strand: Arc 2 slice 1 (#332), kernel (#333, #337, #354), truth (#334, #341, #350, #360, #361, #363), reach and install (#338, #340, #347, #344, #343, #331), and fixes and tooling. The per-train split is not recorded in the wiki and is marked UNVERIFIED rather than reconstructed.
3. **§6 items re-verified against `origin/dev`:**

   | Item | Status 2026-12-16 | Evidence |
   |---|---|---|
   | 6.2 terminal truth | STILL OPEN, narrowed | `run()` and `runStream()` share `deriveTaskOutcome` (`run-task-effect.ts:332`, `execute-stream.ts:568`, `derive-outcome.ts:99`); it still rebuilds from `reasoningSteps` (`builder/helpers.ts:206`, `:293`) |
   | 6.3 stream daemon | STILL OPEN, narrowed | `forkDaemon` at `execute-stream.ts:825`, interrupted on abort; `stream-terminate-no-further-calls.test.ts`. `execution-engine.ts:588` is debrief only. Other runtime daemon sites not audited: UNVERIFIED |
   | 6.4 two execution boundaries | RESOLVED | `act.ts:656` calls `executeToolAndObserveBatch`; sole non-test `executeNativeToolCall(` caller is `tool-observe.ts:764`; `one-execution-boundary.test.ts`. Stale comment at `tool-observe.ts:642` |
   | 6.9 unvalidated trace | RESOLVED | `parseTrace` (`replay.ts:42`) runs `checkTraceEvent` (`event-schemas.ts:662`), commit `6901db518` |
   | 6.10 config representations | STILL OPEN | six representations still defined (`_state.ts:68`, `runtime-construction.ts:126`, `runtime-types.ts:139`, `types.ts:787`, `agent-config.ts`, `to-config.ts:175`); exact count of seven and layer-graph split UNVERIFIED |
4. **Comparator ruling: "reasoning extras off" is the accepted kernel-overhead floor for now.** No raw-API comparator is built. True kernel-versus-raw-API overhead stays unstated. Wherever overhead is cited, the wording is "measured against reasoning extras off, not against a raw API loop." The 15% token leg of the lift rule (09 §2) is unchanged.
5. **Next work is re-ranked** (09 §7.1):
   1. Ship the combined release (Trains 1-3, 0.22.0 proposed; tag and publish owner-gated).
   2. Frontier cost and correctness: #355 (Anthropic prompt cache never reads on Haiku), #357 (`max_tokens` with no content), #356 (trace truncation).
   3. Convergence debt (§6) plus the comparator ruling above.
   4. Train 4, Persistent Bot Mode (#335 RFC), only after the Harness and Research Lead completes a landscape check, because 09 §7 sequences Arc 3 and teams behind Steps 1-3 and C5.
   5. Warden and tooling work (memory pilot PR #364 on hold) in free slots only, unless it slows the factory.
6. **§7's "Then, and only then: Arc 2" line is updated:** Arc 2 slice 1 landed (#332) and the bring-your-own `rax eval gate` leg landed (#341). 08 §5's policy enforcement test matrix and honesty-default-on ablation decision are not shown closed here (UNVERIFIED).

## Consequences
- **No invariant in 09 §2 is weakened.** The lift rule, honest-claims law, modality-neutral core and the instrument-first rule stand as written.
- **Honest-claims wording** applies to every public overhead statement from now on. A doc, README or release note that cites overhead without the "reasoning extras off" qualifier is a defect.
- **Train 4 does not start on the RFC alone.** It waits for the landscape check and for 09 §7's ordering (Steps 1-3 and C5).
- **Open follow-ups, not done here:** fix the stale comment at `tool-observe.ts:642` (kernel-warden); audit the other runtime `forkDaemon` sites for criticality; verify Arc 2's policy test matrix and the honesty-default-on decision.
- **Not touched by this amendment:** `ROADMAP.md`, `wiki/Hot.md` and the What's New page. PR #367 syncs those.
- **Tension to resolve by the owner, not by this doc:** [[2026-12-05-adoption-focus-feature-freeze]] parked feature work; Trains 1-3 contain feature PRs that landed after it. This doc records what landed and does not rule on the freeze.

## Evidence
- npm `reactive-agents` 0.21.0, 2026-12-11; `git log v0.21.0..origin/dev`; `gh pr list --state merged`.
- `packages/runtime/tests/wither-census.test.ts` (91 withers: 62 PROVEN, 23 UNOBSERVABLE-DETERMINISTIC, 6 INFRA).
- `wiki/Research/Harness-Reports/improvement-ledger.json` (93 entries); `wiki/Research/Ablations/2026-12-02-adaptive-mechanisms.md`; `wiki/Research/Ablations/2026-12-15-resource-meter/README.md`.
- Issues #327, #355, #356, #357, #335; PRs #332, #364, #367.
