---
type: research
status: draft
created: 2026-12-22
tags: [convergence, wave-0, baseline, prompt-prefix, tool-surface, harness-chrome, zero-token]
---

# Convergence Wave 0 baseline: what the harness puts on the wire

Zero tokens, zero production change. Slices 0.1 (wire probe, SDK and Cortex arms), 0.2a (trace mining) and 0.4 (power note) give Waves 1 to 4 measured numbers where they had estimates.

Decision rule, fixed before measuring: the probes record stability, they do not judge it. A churn verdict is a finding, not a failure. Token figures are `ceil(chars / 4)` estimates, not tokenizer counts.

## 1. Wire probe: three kernel iterations per arm

Each arm ran three iterations (run > pass > iteration; an iteration is one kernel think call) on the test provider. The capture seam is `withReplayLLM` over a recording wrapper, so every figure is the exact `CompletionRequest` the kernel sent: system prefix = `systemPrompt`; volatile tail = the messages after the last assistant message; tool schema = `JSON.stringify(tools)`. Hashes are sha256, first 12 hex chars; `toolsHash` is over canonical JSON (a reorder counts as churn).

Verdicts (plain):

| arm | iter-0 tool count | system prefix | tool list |
|---|---|---|---|
| sdk-default (`.withTools()`) | 0 | stable | stable (empty) |
| sdk-builtins-file (`builtins: "file"`) | 5 | stable | stable |
| sdk-builtins-file-bigresult (supplementary) | 5 | stable | CHURN (5 to 6 tools) |
| cortex-auto | 3 | stable | CHURN (3 to 4 tools) |
| cortex-read-only | 3 | stable | CHURN (3 to 4 tools) |
| cortex-orchestrator-home | 40 | CHURN (+77 chars at iter 0 to 1) | stable |
| cortex-agent-control | 3 | stable | CHURN (3 to 4 tools) |

Exact iter-0 tool names:

- sdk-default: none. A bare `.withTools()` registers no capability tools; the framework prints that notice itself. It is the documented behavior, not an instrument fault, and it means the "default SDK" wire carries a 2-char tool schema.
- sdk-builtins-file, sdk-builtins-file-bigresult: `file-read`, `list-directory`, `file-write`, `file-edit`, `grep`.
- cortex-auto, cortex-read-only, cortex-agent-control: `brief`, `find`, `discover-tools`.
- cortex-orchestrator-home (40): `web-search`, `crypto-price`, `http-get`, `file-read`, `list-directory`, `file-write`, `file-edit`, `grep`, `code-execute`, `list_autonomics`, `create_autonomic`, `update_autonomic`, `simulate_autonomic_trigger`, `run_autonomic_now`, `delete_autonomic`, `list_triggers`, `upsert_trigger`, `toggle_trigger`, `simulate_trigger`, `delete_trigger`, `list_connector_resources`, `create_connector_trigger`, `list_fleet_bots`, `get_bot_team`, `update_bot_team`, `delegate_plan`, `spawn_worker`, `list_workers`, `message_worker`, `stop_worker`, `clear_completed_workers`, `pin_memory`, `tidy_memory`, `memory_graph`, `spawn-agent`, `manage-agents`, `brief`, `activate-skill`, `find`, `request_user_input`.

Per-iteration sizes (chars / token estimate) and hashes:

| arm | iter | tools | tool schema | system prefix | volatile tail | systemHash | toolsHash |
|---|---|---|---|---|---|---|---|
| sdk-default | 0 | 0 | 2 / 1 | 235 / 59 | 242 / 61 | 2939ee78aef6 | 4f53cda18c2b |
| | 1 | 0 | 2 / 1 | 235 / 59 | 475 / 119 | 2939ee78aef6 | 4f53cda18c2b |
| | 2 | 0 | 2 / 1 | 235 / 59 | 579 / 145 | 2939ee78aef6 | 4f53cda18c2b |
| sdk-builtins-file | 0 | 5 | 6540 / 1635 | 403 / 101 | 242 / 61 | fc6a8a1ffef5 | 1a987cae5624 |
| | 1 | 5 | 6540 / 1635 | 403 / 101 | 833 / 209 | fc6a8a1ffef5 | 1a987cae5624 |
| | 2 | 5 | 6540 / 1635 | 403 / 101 | 766 / 192 | fc6a8a1ffef5 | 1a987cae5624 |
| sdk-builtins-file-bigresult | 0 | 5 | 6540 / 1635 | 403 / 101 | 242 / 61 | fc6a8a1ffef5 | 1a987cae5624 |
| | 1 | 6 | 8105 / 2027 | 403 / 101 | 3426 / 857 | fc6a8a1ffef5 | 902607cb8245 |
| | 2 | 6 | 8105 / 2027 | 403 / 101 | 507 / 127 | fc6a8a1ffef5 | 902607cb8245 |
| cortex-auto | 0 | 3 | 2907 / 727 | 438 / 110 | 242 / 61 | ccab925d85bb | a8bfd92a2809 |
| | 1 | 4 | 4556 / 1139 | 438 / 110 | 767 / 192 | ccab925d85bb | 645953eb3f05 |
| | 2 | 4 | 4556 / 1139 | 438 / 110 | 700 / 175 | ccab925d85bb | 645953eb3f05 |
| cortex-read-only | 0 | 3 | 2907 / 727 | 438 / 110 | 242 / 61 | ccab925d85bb | a8bfd92a2809 |
| | 1 | 4 | 4556 / 1139 | 438 / 110 | 767 / 192 | ccab925d85bb | 645953eb3f05 |
| | 2 | 4 | 4556 / 1139 | 438 / 110 | 700 / 175 | ccab925d85bb | 645953eb3f05 |
| cortex-orchestrator-home | 0 | 40 | 40788 / 10197 | 3418 / 855 | 242 / 61 | 05775fd70030 | b5a1481349fe |
| | 1 | 40 | 40788 / 10197 | 3495 / 874 | 767 / 192 | e4de66820402 | b5a1481349fe |
| | 2 | 40 | 40788 / 10197 | 3495 / 874 | 700 / 175 | e4de66820402 | b5a1481349fe |
| cortex-agent-control | 0 | 3 | 2907 / 727 | 743 / 186 | 242 / 61 | 67cfa99d7e9f | a8bfd92a2809 |
| | 1 | 4 | 4556 / 1139 | 743 / 186 | 767 / 192 | 67cfa99d7e9f | 645953eb3f05 |
| | 2 | 4 | 4556 / 1139 | 743 / 186 | 700 / 175 | 67cfa99d7e9f | 645953eb3f05 |

### What the numbers say

1. Tool-surface churn is common and cheap to see. Four of seven arms change their tool list between iteration 0 and 1. In all three non-orchestrator Cortex arms the cause is the same: after the model reads a file, tool disclosure adds a fourth tool (3 to 4 tools, 2907 to 4556 schema chars, +1649). The SDK bigresult arm shows a different trigger: a large tool result adds `recall` (5 to 6 tools, 6540 to 8105 schema chars, +1565). Either change invalidates a cached tool list at iteration 1. This is a finding about the harness surface, and both triggers are conditional on tool results, so a probe that only reads missing files (the two main SDK arms) cannot see the second one.
2. The system prefix is stable in every arm but one. cortex-orchestrator-home grows by 77 chars between iteration 0 and 1 (3418 to 3495) and then holds; the new hash `e4de66820402` is the one a cache would key on from iteration 1. The probe records the change but does not explain it (it records the length and hash, not the diff). Cause not yet identified; Wave 1 should diff the two prefixes before designing around it.
3. cortex-auto and cortex-read-only are byte-identical on the wire (same hashes, sizes, tool names). Under this probe the `read-only` posture changes nothing visible, so any wire-level claim that the posture shapes the model's surface is not supported by these arms.
4. cortex-agent-control adds 305 chars to the system prefix (743 vs 438) and its tool list matches cortex-auto; the session-control tool is not in the wire tool list (reported by the cortex-warden).
5. Weight of chrome: the orchestrator-home arm sends 40788 schema chars (about 10,200 tokens est) plus a 3.4k-char prefix before the model reads the task. The default SDK `builtins: "file"` arm sends 6540 chars. The tool schema, not the prefix, is the large and variable part in every arm.
6. The system prefix carries a `Date:` line (for example `Date: Tuesday, December 22, 2026`). Within one run it is constant, so it never shows up as churn in a three-iteration probe. Across a calendar-day boundary the prefix hash changes, so a cache entry written yesterday cannot match today. A three-iteration probe cannot detect this; it is stated here because Waves 1 to 4 will reason about cache stability.

### Instrument checks and limits

- A surprising number indicts the instrument first. The tool counts (3 to 4, 5 to 6) were cross-checked against the trace-recorded `toolSchemaNames` for the SDK arm: the wire request and the `llm-exchange` record agree on tool names and system-prompt text. The first probe of this seam used scripted reads of missing files and showed no `recall`; the `recall` appearance only shows with a large result. That is why the bigresult arm exists.
- The test provider scripts the model's turns. Arms measure what the harness sends given those turns, not what a live model would choose. A live model that calls different tools would trigger different disclosure.
- Three iterations is the window. Longer runs may add more surface changes.
- Cortex arm numbers come from the cortex-warden's test (`apps/cortex/server/tests/convergence-wave0-probe.test.ts`), run separately with the same definitions; merged by `convergence-wave0-probe.ts --merge`. The merge rejects duplicate arm names.
- The per-iteration volatile tail includes tool-result messages, so it grows with the scripted results; it is not a pure measure of harness text. The harness-only tail is the `harnessTail` field in the trace mining below.

## 2. Trace mining: how often harness chrome fires in recorded runs

6,056 traces scanned: benchmarks 7, wiki 612 (188 other JSONL files skipped as not traces), `~/.reactive-agents/traces` 5,437. Rule fixed before measuring: a trace without a field drops out of that row's denominator (it is not counted as "did not fire"); a row nothing can answer is `n/a`. Full table with all guidance kinds: `trace-mining.md`; raw: `trace-mining.json`.

| rank | metric | applicable traces | fired in | rate | volume |
|---|---|---|---|---|---|
| 1 | standing-frame section present | 1,180 | 1,165 | 98.7% | 3,833 exchanges, 3,472,026 chars |
| 2 | guidance section present | 1,180 | 893 | 75.7% | 1,753 exchanges, 584,758 chars |
| 3 | guidance kind `actReminder` | 5,853 | 3,238 | 55.3% | 6,243 snapshots, 1,169,898 chars |
| 4 | harness tail recorded | 1,180 | 458 | 38.8% | 1,338 exchanges, 913,356 chars |
| 5 | observation masking eligible (more than 4 executed results, an older one over 400 chars) | 2,310 | 500 | 21.6% | 12,489 executed results |
| 6 | observation masking, loose test (more than 4 results over 400 chars) | 2,310 | 409 | 17.7% | 6,451 results over 400 chars |
| 7 | signal kind `redirect` | 6,056 | 577 | 9.5% | 1,057 signals, 119,310 chars |
| 8 | guidance kind `errorRecovery` | 5,853 | 541 | 9.2% | 1,567 snapshots, 285,204 chars |
| 10 | cache_read tokens above 0 | 3,582 | 300 | 8.4% | 7,722,649 cache-read of 70,262,745 tokens in |
| 13 | guidance kind `icsGuidance` | 5,853 | 233 | 4.0% | 2,734 snapshots, 747,307 chars |
| n/a | `stableMessageCount` vs `cache_read` | 0 | 0 | n/a | not carried by any trace event or exchange field |

Reading it:

- The standing frame and a guidance section ride on almost every attributed exchange. Averages are about 906 chars per standing-frame exchange and about 334 chars per guidance exchange. These are the largest recurring chrome by volume and by rate.
- `icsGuidance` is rarer by trace (4.0%) but heavy when present: 747,307 chars over 2,734 snapshots, about 273 chars per snapshot.
- Observation masking would be eligible in about one run in five among runs that executed tool results. It is off by default, so this is potential, not measured activation.
- Cache read is nonzero in 8.4% of the 3,582 traces whose exchanges report a cache figure at all; across those traces 11% of input tokens were served from cache (7.72M of 70.26M). Whether that is low because prefixes churn cannot be told from traces: `stableMessageCount` is not recorded, so the join the brief asked for is n/a. It would need one new trace field from the producing package.

Instrument limits:

- Only traces recorded after context attribution (2026-12-01) carry `context` sections: 1,180 of 6,056. Rows 1, 2 and 4 read that subset. Older traces drop out; they are not counted as non-firing.
- Guidance-kind rows come from `kernel-state-snapshot.pendingGuidance`. A kind pending across several snapshots counts once per snapshot, so snapshot counts are an upper bound on turns. Flag and list kinds (`loopDetected`, `pendingSignals`, `requiredToolsPending`) have no text, so they show 0 chars.
- Tool results in a trace are the raw result and may be clipped (`resultTruncated`); a clipped result reads short, which under-counts masking eligibility.
- The home-trace pool (5,437 of 6,056 traces) may include test, probe and benchmark traces from this machine, not only user runs. Provenance was not filtered. Treat rates as "recorded on this machine", not as a user population.
- A trace is a file; a file with several runs is counted once.

## 3. Shell corpus pointer

The tools-warden's labelled shell-command corpus is `packages/tools/tests/fixtures/shell-benign-corpus.jsonl`: 265 entries (203 read, 30 write, 32 unknown); 198 mined, 67 curated. The labels came from a scratch heuristic, not from an audited classifier, so the Wave 3 shell-classification slice (3.1) must audit them before using any rate derived from them. This report does not use the corpus.

## 4. Power note and the unconfirmed F6 margin

See `power-and-paired-replay-note.md`. Headline: detecting +3pp at p = 0.5 needs 4,356 runs per arm on independent arms; a matched-seed McNemar design needs 434 to 4,359 pairs depending on discordance (870 at 10% discordance); proving a removal non-inferior (10pp margin, -3pp point floor) needs about 394 runs per arm or 80 to 240 pairs per tier.

Provenance flag: the non-inferiority margin comes from the 2026-11-18 measurement-overhaul plan (revision item 5). No document in the wiki defines "F6" by that label, so it is unconfirmed that these are the numbers F6 ratified. The margin must be confirmed before the 09 amendment quotes it. This report makes no amendment to `09-UNIFIED-PROGRAM.md`.

## 5. What this does not show

- No live-model behavior. Every arm is scripted on the test provider.
- No cache hit measurement per arm: the arms have no provider cache, only hashes. A stable hash is a precondition for a cache hit, not proof of one.
- No cause for the orchestrator prefix growth, and no check that disclosure-driven tool additions would fire under a live model with the same task.

## Reproduce

```
bun packages/benchmarks/src/convergence-wave0-probe.ts --out probe-combined.json --merge <cortex-arms.json> --md probe-combined.md
bun packages/benchmarks/src/convergence-wave0-trace-mining.ts --out trace-mining.json --md trace-mining.md
bun run repo test apps/cortex/server/tests/convergence-wave0-probe.test.ts   # produces the Cortex arms (WAVE0_PROBE_OUT=<path>)
```
