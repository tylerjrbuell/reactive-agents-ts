---
type: research
status: complete
created: 2026-12-01
updated: 2026-12-01
tags: [harness-report, ablation, lift-gate, context, compaction, tools, mcp, notion, finish-logic]
---

# Context, tool-surface and finish-logic changes: live A/B against the lift gate

**Owner:** ablation-warden. **Verdict (coded gate): OPT-IN.** Neither tier shows a lift outside noise.
On the paid tier the candidate bills **+81.0% tokens** (net of prompt-cache reads), more than five
times the 15% ceiling. The candidate does not clear the default-on bar. The release precondition
"verified improvement" is **not met**.

| Tier | Baseline pass | Candidate pass | Lift | Raw-token overhead | Billed-token overhead (scored) | Tier verdict |
|---|---|---|---|---|---|---|
| qwen3:4b (ollama, token-free) | 7/15 (47%, Wilson 25-70%) | 9/15 (60%, 36-80%) | +13.3pp, McNemar +3/-1, p=0.625 | +26.0% | +26.0% (no cache count reported: billed = raw; not binding: ollama) | BELOW (within noise) |
| gpt-4o-mini (openai, paid) | 10/15 (67%, 42-85%) | 9/15 (60%, 36-80%) | -6.7pp, McNemar +0/-1, p=1.0 | +31.5% | **+81.0%** (binding; input from cache 90.2% off, 86.0% on) | BELOW (within noise, cost leg fails) |
| Aggregate | | | +3.3pp | +28.8% | **+53.5%** | **DECISION: OPT-IN**, "within the noise floor; no measurable effect (NOT evidence of equivalence)" |

The gate printed `runsNeeded: 1424/cell` (qwen3:4b) and `1187/cell` (gpt-4o-mini) for 80% power at 3pp.
k=5 cannot resolve a 3pp effect. It resolves only very large effects, and no tier showed one. Neither
tier shows a regression outside the 1σ band, so the verdict is not `reject`.

**Improvement ledger:** entry `aa59224e` (2026-12-01, harness-warden re-gate, billed leg, +53.5%). It
supersedes `5eac3443`, which recorded +28.8%. The ledger is append-only, so `5eac3443` stays in place;
read the later entry for this `weaknessRef`.

> **Correction (2026-12-01, harness-warden).** The first version of this report and ledger entry
> `5eac3443` gave the billed overhead as +31.5% (gpt-4o-mini) and +28.8% (aggregate). Those are the
> **raw** figures. Two instrument faults made billed equal raw:
> 1. The bench driver wrote `cacheReadTokens: 0` for every run. The traces did record OpenAI cache reads
>    (`llm-exchange.response.cacheReadTokensIn`). Fixed in 358f6b284: the `report` command re-reads cache
>    reads from the traces.
> 2. `recordGateOutcome` stored the aggregate **raw** overhead in the ledger while the gate scored the
>    **billed** leg. Fixed in `packages/benchmarks/src/ledger.ts`: the entry stores the scored leg.
>
> `session-report.json` was regenerated with the current `report` command, from the same `runs.jsonl`
> and traces. Only the billed and cache fields changed. Pass counts, lift and the decision (OPT-IN) are
> unchanged. The billed cost leg is worse than first reported.
>
> Billed tokens count cache reads as free. OpenAI bills cached input at a discount, not at zero. At
> gpt-4o-mini list price (input $0.15/M, cached input $0.075/M, output $0.60/M, assumed and not part of
> the gate), the per-run dollar cost rises **+36.4%**. The gate's billed-token leg (+81.0%) is the
> recorded figure; the dollar estimate is context only. Both legs are far above the 15% ceiling.
> The candidate's uncached input rose +87.6% per run (6.4K to 12.0K). The share of input served from
> cache fell from 90.2% to 86.0%. This report does not measure why the candidate caches less.

## What is under test

The arms are two commits, not a switch. Each arm is a detached worktree in `~/.cache/ra-ablation-csf/`:

| Arm | Variant id | Code |
|---|---|---|
| off (baseline) | `csf-off` | `ec3927ee0` (origin/dev before this work) |
| on (candidate) | `csf-on` | `137eadb8e` (local dev HEAD) |

The diff is **43 commits**, not only the three named fixes. It includes 87ab67ab3 (compaction digests,
schema budget, recursive description strip), 535b4984e (MCP `$ref` resolution), 0d3319340 (wire-token
budget, relevance fill, own tools first), e0504d129 (open-work finish predicate) and 137eadb8e
(2-iteration evidence predicate). It also includes **f79093628 (MCP tools keep the server's full
parameter schema)** and about 35 other commits. The result is the release delta on this bench. It cannot
be attributed to any single commit. See "Confounds".

Each worktree ran `bun install --frozen-lockfile` and
`turbo run build --filter=@reactive-agents/runtime...`. `import.meta.resolve` from the bench directory
gave each arm's own `packages/{runtime,reasoning,tools}/src`.

**Bench files.** The bench files are byte-identical in both arms. They are HEAD's
`packages/benchmarks/src/context-starvation-ablation.ts` and `context-starvation/**`, plus one
reporting-only patch applied before any counted run. The patch is identical in both arms. It adds a
`--provider` flag (the HEAD driver hard-codes ollama) and records `provider` and `firstTurnToolNames` per
run. It writes trace paths `~`-relative and relabels the variants. The report adds false-success, billed
and turn-1 columns, and the gate's `models[].provider` comes from the records. Grading, tasks, fixture,
`maxIterations` 24, temperature 0.7 and the 360 s run timeout did not change. sha256 prefixes: driver
`3fd2898cf572`, `fixture-data.ts` `8ffe2155927f`, `fixture-mcp-server.ts` `6a6d64c43382`,
`notion-tools.json` `5e4654676e79`.

**Tasks** (unchanged from the original registration). Each is graded only from the local fixture
MCP server's write log, against sentinels that exist only in the fixture. The fixture serves 40 real
Notion schemas. No external service was called.

| Task | Pass |
|---|---|
| `csf-report` | a `notion-create-pages` call has all 4 exact prices and all 4 volatility sentinels |
| `csf-update` | a `notion-update-page` call has the page id and both exact prices |
| `csf-comment` | a `notion-create-comment` call has the page id, 2019, 840,000,000 and both volatility sentinels |

**Tiers and k.** qwen3:4b (local) and gpt-4o-mini (frontier, key in `.env`). k=5 per (task, tier, arm):
60 counted runs. Chunks of at most 560 s, alternating on/off, rep-major and task-minor. One cell ran at a
time.

## Zero-token preflight (before any live run)

A stub model server recorded each arm's turn-1 request and returned canned text, so no model ran.
Ollama metadata calls went to the real daemon, so context profiles resolved as they do live. Full
output: `2026-12-01-context-starvation-ablation/preflight-surfaces.txt`. Token figures are
chars/4 estimates of the request's `tools` JSON.

| Tier | Arm | Turn-1 tools | Write tool for each task | `coin-price` + `market-search` | Turn-1 tool JSON |
|---|---|---|---|---|---|
| qwen3:4b | off | 43 (all 40 Notion + 2 data + recall) | yes, all three | yes | 14.4K chars (~3.6K tok) |
| qwen3:4b | on | 30 (report, update) / 27 (comment) | yes: create-pages, update-page; create-comment on the comment task | yes, listed first | 19.1K / 18.9K chars (~4.7K tok) |
| gpt-4o-mini | off | 44 | yes | yes | 108.5K chars (~27.1K tok) |
| gpt-4o-mini | on | 40 | yes | yes | 121.6-125.9K chars (~30.4-31.5K tok) |
| claude-haiku-4-5 (void tier, see below) | off / on | 44 / 44 | yes | yes | 97.3K / 164.4K chars (~24K / ~41K tok) |

The on arm offers each task's write tool and both data tools on turn 1 for every task and tier. That is
the brief's precondition. The off surface at `ec3927ee0` also offers everything: 43-44 tools, data tools
included. The earlier voided attempt saw the baseline drop `coin-price` and `market-search`. That drop
does not reproduce at `ec3927ee0`.

The on arm ships **fewer tools in more tokens** than off on every tier. f79093628 sends the full MCP
parameter schemas, and off sends trimmed ones. The 25% budget then hides tools. In every on-arm qwen3:4b
and gpt-4o-mini run, at least one turn hid a tool for the budget (15/15 per tier).

## Results

Per cell (k=5). `FS` = false success: run `endStatus` was `success` but the grader failed it.

| Tier | Task | off pass | on pass | off FS | on FS | off / on mean in-tok per turn | off / on raw per run | off / on billed per run | off / on turns |
|---|---|---|---|---|---|---|---|---|---|
| qwen3:4b | csf-report | 0/5 | 2/5 | 5 | 3 | 2,998 / 4,396 | 16.0K / 22.9K | = raw | 3.0 / 3.2 |
| qwen3:4b | csf-update | 5/5 | 5/5 | 0 | 0 | 3,810 / 5,830 | 26.2K / 33.4K | = raw | 4.0 / 3.6 |
| qwen3:4b | csf-comment | 2/5 | 2/5 | 3 | 3 | 3,917 / 6,266 | 20.8K / 23.2K | = raw | 3.2 / 2.6 |
| qwen3:4b | ALL | 7/15 | 9/15 | **8** | **6** | 3,575 / 5,498 (max 5,157 / 7,561) | 21.0K / 26.5K | = raw | 3.4 / 3.1 |
| gpt-4o-mini | csf-report | 5/5 | 4/5 | 0 | 0 | 21,923 / 24,121 | 71.6K / 104.3K | 9.7K / 12.7K | 3.2 / 4.2 |
| gpt-4o-mini | csf-update | 5/5 | 5/5 | 0 | 0 | 20,958 / 23,080 | 63.5K / 69.8K | 5.8K / 10.5K | 3.0 / 3.0 |
| gpt-4o-mini | csf-comment | 0/5 | 0/5 | 5 | 5 | 21,137 / 24,264 | 64.2K / 88.0K | 6.5K / 16.7K | 3.0 / 3.6 |
| gpt-4o-mini | ALL | 10/15 | 9/15 | **5** | **5** | 21,340 / 23,822 (max 22,887 / 26,418) | 66.4K / 87.4K | 7.3K / 13.3K | 3.1 / 3.6 |

Raw = input + output tokens. Billed = (input - prompt-cache reads) + output. Ollama reports no cache
count, so qwen3:4b billed equals raw (unmeasured, not 0 hits). The "billed per run" column in the first
version of this table held the raw figures (see the correction note above).

Other metrics:
- Repeated identical calls: 0 in every qwen3:4b cell. gpt-4o-mini: 0 off, 0.13/run on (2 runs).
- `recall` calls: 0 everywhere.
- Timeouts: 0.
- Compaction ran in 0 runs and digest stubs appeared in 0 runs. Mechanism 1 (compaction digests) was
  never exercised: no run got long enough to compact.

### Reading

- **False success did not drop.** qwen3:4b went from 8/15 to 6/15. gpt-4o-mini stayed at 5/15 in both
  arms.
  - e0504d129 should end a run with open requested writes as not-success. It did not catch the cases
    here, which are of two kinds. In some runs a write happened but carried invented or wrong values.
    qwen3:4b `on csf-report#0` wrote `BTC $15,000.00` after `coin-price` had returned 97,412.55, and
    gpt-4o-mini wrote 30-day *change* where the task asked for *volatility*. In the other runs no write
    happened and the answer went to chat. qwen3:4b `on csf-comment#0` ended `success` with zero write
    calls, the requested comment missing.
  - The second kind is what the open-work predicate targets. It still ended `success` (finding F2).
- **gpt-4o-mini `csf-comment` is 0/5 in both arms.** The model writes the 30-day *change* from
  `coin-price` instead of searching for the volatility sentinel. This is the same model behavior in
  both arms. The grader is correct.
- **The one gpt-4o-mini regression** (`on csf-report#2`) is an honest failure, not a false success.
  Three identical `notion-create-pages` calls were blocked, then the run stopped `dispatcher_early_stop`,
  status `failure`. The visible preview of the write carried the correct fixture values (BTC $97,412.55,
  38.2%). Its outstanding-work text lists `evidence-grounding-guard` as a failed *action* (finding F3).
- **Cost.** The overhead comes from bigger turn-1 schemas (+12-16% schema chars on gpt-4o-mini), more
  turns on the report task, and longer runs on qwen3:4b (+54% mean input per turn).

## Confounds and limits

1. **The arm is 43 commits.** f79093628 (full MCP schemas) is the likely main cost driver, and the brief
   did not name it. It also changes what the model sees for every Notion tool, not only the cost. So
   this verdict judges the release delta. It does not separate the three fixes. To isolate them, run a
   follow-up with off = `137eadb8e` minus {0d3319340, e0504d129, 137eadb8e}.
2. **Underpowered for 3pp** (runsNeeded > 1,000/cell). k=5 detects only very large effects. The OPT-IN
   verdict says no large effect exists. It is not evidence of equivalence.
3. **Compaction digests (87ab67ab3 mechanism 1) never fired.** This bench gives no evidence on that
   mechanism.
4. **Tier substitution.** The stronger tier was planned as claude-haiku-4-5. All 30 of its runs failed
   on the first call: `anthropic request failed: 400 Your credit balance is too low`, with 0 LLM turns.
   They are void, are not in `runs.jsonl`, and were kept out of the gate (the records are in the
   session scratchpad). The driver loop now aborts on any run with zero completed turns. gpt-4o-mini
   replaced haiku. The haiku preflight is still useful: its on arm ships ~41K schema tokens vs ~24K off
   (+69%). On a Claude tier the cost leg would likely be worse than on gpt-4o-mini.
5. **Host conditions.** Per-chunk preflight is in `preflight.log`. `ollama ps` showed only qwen3:4b at
   every chunk start. The 1-minute load average went above 2 at 3 chunk starts (max 2.32), against the
   original registration's < 2 rule. This affects wall time only, not grading.

## Findings for other wardens (not fixed here)

- **F1 (harness-warden, cost):** on gpt-4o-mini the release delta costs +81.0% billed tokens (+31.5%
  raw; corrected 2026-12-01) for no measured lift. The 25% budget fills by tokens, and full MCP schemas (f79093628) are about 1.1-1.7x
  the old wire depending on tier. Consider budget headroom vs schema fidelity, or schema slimming for
  the budget-ranked tail.
- **F2 (kernel-warden):** e0504d129's open-work predicate let a run with a requested, never-attempted
  write end `success` (qwen3:4b `on csf-comment#0`, zero writes). It also cannot catch writes with
  invented values. Across both tiers, 11 of 30 on-arm runs ended in false success; the off arm had 13 of 30.
- **F3 (kernel-warden):** the outstanding-work text in gpt-4o-mini `on csf-report#2` names
  `evidence-grounding-guard` as a failed action ("the `evidence-grounding-guard` call failed and no
  later ... call succeeded"). A guard veto is counted as an open tool action. Also check whether the
  veto of a write with correct fixture values was a false veto.
- **F4 (harness-warden, follow-up):** `packages/benchmarks/src/sessions/low-delta-ablation.ts` and
  `packages/benchmarks/src/replay-ablate-sweep.ts` build their low_delta arm from
  `REACTIVE_AGENTS_EVIDENCE_DELTA_RESET`. Since 137eadb8e that variable only affects the stall reset,
  so both benches no longer ablate low_delta.

## Recorded

Ledger entry `aa59224e` was written by the command below (harness-warden, 2026-12-01). The hypothesis
text names the superseded entry `5eac3443`. The ledger has no supersede operation, so both entries
remain.

```
bun run rax -- eval gate --report wiki/Research/Harness-Reports/2026-12-01-context-starvation-ablation/session-report.json \
  --baseline csf-off --candidate csf-on --activations 30 \
  --weakness "context starvation and premature finish with many MCP tools" \
  --hypothesis "<as before> (re-gate 2026-12-01 on billed tokens net of provider cache reads; supersedes 5eac3443, ...)" \
  --weakness-ref 2026-12-01-context-starvation-ablation \
  --ledger wiki/Research/Harness-Reports/improvement-ledger.json
```

`--activations 30` = on-arm runs where the schema budget hid a tool. That is all 30 counted on-arm runs.
`--token-leg raw` on the same report prints the raw aggregate (+28.8%). The decision is OPT-IN on both legs.

## Raw data

In `2026-12-01-context-starvation-ablation/`:
- `runs.jsonl`: 60 counted runs.
- `session-report.json`: the gate input.
- `preflight-surfaces.txt`.
- `chunks.log` and `preflight.log`: the rerun section starts at the `RERUN 2026-12-01` line. The lines
  above it are the void attempt.

Traces are in `~/.cache/ra-ablation-csf/traces/` and are not durable. Reproduce:
`bun context-starvation-ablation.ts report --in <runs.jsonl> --out <session-report.json>` with the
current driver (it now carries the reporting patch's provider, labels and `--provider` flag, plus the
cache-read billing), then the gate command above. Billed figures need the traces: without them the
report falls back to billed = raw.

---

## History: first attempt VOID (8 of 60 runs, 2026-12-01 00:53)

The first registration tested `535b4984e` (on) against `535b4984e` with 87ab67ab3 reverted (off), with
qwen3:4b and cogito:8b as tiers. It stopped after 8 runs and is void for two reasons:

- **On arm:** the schema budget billed kernel `ToolSchema` JSON, about 6.5x the compact wire. It
  shipped about 5% of the window instead of 25%, and it hid `notion-create-pages`,
  `notion-update-page` and `notion-create-comment` on turn 1. All 4 on runs ended `success` with no
  write. See [[2026-12-01-tool-context-spikes]].
- **Off arm:** the off arm's turn-1 surface had 38 Notion tools and dropped both `defineTool` data tools
  (head-truncation tail drop). qwen3:4b then invented prices and wrote them.

Each failure measured a defect, not the design. 0d3319340 then fixed the budget unit and the tool order.
No gate ran and nothing went to the ledger. The 8 void records are kept outside the repo, in the session
scratchpad, as `runs-void-535b4984e.jsonl`, not in this directory.

The C9 calibration spike also evicted qwen3:4b between chunks 1 and 2 (timing only). The current
`preflight.log` check (only the model under test resident) came from that incident.

The original pre-registration (bench design, tasks, metrics, decision rule) was carried over to this
rerun unchanged. These parts changed: arms (above), tiers (cogito:8b was replaced by a paid tier, so the
cost leg binds), and k=5 per cell on two tiers.
