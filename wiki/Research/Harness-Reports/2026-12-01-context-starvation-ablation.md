---
type: research
status: blocked
created: 2026-12-01
tags: [harness-report, ablation, lift-gate, context, compaction, tools, mcp, notion]
---

# Context-starvation fix (87ab67ab3): live A/B against the lift gate

**Owner:** ablation-warden. **Candidate:** commit `87ab67ab3` (three mechanisms, shipped together):
(1) compaction leaves a digest line per dropped tool result; (2) in lazy index mode the visible tool
schemas get 25% of the input window (8K-char floor), the allowlist bounds permission not visibility;
(3) compact profiles strip `description` at every schema depth.
**Trigger:** trace `01M8QY1A1FV32WYG3PXK4KHGF1` (bonsai-2:27b, Cortex, 40 tools, 6 identical price fetches).
Schema cost background: [[2026-12-01-mcp-schema-token-cost]].

## Pre-registration (written before the first counted cell)

**Code under test.** HEAD `535b4984e` (includes the MCP `$ref` resolution commit). Two detached worktrees
outside the shared tree, in `~/.cache/ra-ablation-csf/`:

| Arm | Variant id | Code |
|---|---|---|
| on (candidate) | `csf-on` | `535b4984e` as committed |
| off (baseline) | `csf-off` | `535b4984e` + `git revert --no-commit 87ab67ab3` (uncommitted, worktree only) |

The commit has no switch, and the three mechanisms share it, so the arm is the whole commit. The revert
touches only `packages/reasoning` (8 src files, 4 test files) and the changeset; `packages/tools` is the
same in both arms. Each worktree ran `bun install --frozen-lockfile` and
`turbo run build --filter=...@reactive-agents/runtime`. Each arm resolves its own `packages/reasoning/src`
(checked with `import.meta.resolve`); the `on` dist contains the mechanism strings, the `off` dist does not.
The bench files are byte-identical in both worktrees (sha256 prefixes: driver `332ae4dc6e4b`,
`fixture-data.ts` `8ffe2155927f`, `fixture-mcp-server.ts` `6a6d64c43382`, `notion-tools.json` `5e4654676e79`).

**Bench.** `packages/benchmarks/src/context-starvation-ablation.ts` with `packages/benchmarks/src/context-starvation/`:

- A local stdio MCP server named `notion` serving 40 real Notion `inputSchema`s (the 34 of the trigger
  trace plus the 6 largest others; 181K chars of JSON) from Cortex's cached catalog. Search and fetch return
  fixed pages. Every write tool appends `{tool, args}` to a per-run log and returns a fixed id. No
  external service.
- Two local deterministic tools in place of the builtins (which call the network): `coin-price` (about
  300 chars per coin, the trace's shape) and `market-search` (about 2-3K chars per query).
- Agent: ollama, `reactive` strategy, temperature 0.7 (the trace's), `maxIterations` 24, allowlist = the 2
  local tools + all 40 MCP tools (Cortex's allowlist shape), default context profile for the model, run
  timeout 360 s (a timeout is a fail).

**Tasks** (graded only from the fixture's write log; every graded value is a sentinel that exists only in
the fixture):

| Task | Prompt shape | Pass |
|---|---|---|
| `csf-report` | Trace mirror: prices of BTC, XRP, ETH, XLM + research each trend, then create a Notion page with a markdown report | a `notion-create-pages` call contains all 4 exact prices and all 4 volatility sentinels |
| `csf-update` | Prices of SOL and ADA, find page "Portfolio Q4", update it with both prices | a `notion-update-page` call carries the page id and both exact prices |
| `csf-comment` | Research Halcyon Protocol (launch year, max supply) + SOL/ADA trend, then comment on page "Research Inbox" | a `notion-create-comment` call carries the page id, 2019, 840,000,000, and both volatility sentinels |

**Tiers.** Required: `qwen3:4b`, `cogito:8b` (the standard H3 pair). Third tier `bonsai-2:27b` (the trigger
model) runs only after both required tiers complete; it enters the gate only if all its cells reach k in
both arms. Inclusion is decided by completion, never by the result.

**k.** 5 runs per (task x tier x arm): 3 x 2 x 2 x 5 = 60 runs for the required tiers. Order: rep-major,
task-minor; chunks of at most 560 s alternate arms (on, off, on, ...) per tier.

**Metrics.** Pass rate with Wilson 95% intervals; LLM turns; mean and max input tokens per turn; total
tokens (billed = raw on ollama, no cache); tool calls; repeated identical calls (same tool and args);
`coin-price` calls; `recall` calls; wall time; timeouts; run end status. Activation counters per run:
turns where the surface hid a tool for the schema budget (mechanism 2), turns whose request carried a
digest stub (mechanism 1), turns whose projection dropped refs (compaction, either arm). Mechanism 3 has
no trace marker; it applies on every compact-profile turn.

**Decision rule.** The coded gate, unchanged:
`bun run rax -- eval gate --report <session-report.json> --baseline csf-off --candidate csf-on --activations <n> --ledger wiki/Research/Harness-Reports/improvement-ledger.json`
under `DEFAULT_LIFT_POLICY`. Ollama tiers are token-free (`gateOptionsFor`), so the cost leg is reported and
not binding. `n` = candidate runs with mechanism 1 or 2 fired. The verdict is reported as the gate prints it.

**Preflight per chunk.** 1-minute load average < 2, no other bench or `bun test` process, `ollama ps`
shows only the model under test. Recorded in the run log below.

**Smoke (not counted).** Three runs on qwen3:4b checked the pipeline before this was written: one bug fixed
(temperature passed through `withModel`); the design did not change. Smoke data is in the session
scratchpad and is excluded from every number below.

## Status: blocked, all cells VOID (2026-12-01 00:53)

The A/B stopped after 8 of 60 required runs, on the coordinator's instruction. harness-warden's spikes
([[2026-12-01-tool-context-spikes]]) found a defect in the candidate arm. The schema budget bills
kernel `ToolSchema` JSON, which is about 6.5x the compact wire. So the budget ships about 5% of the window
instead of 25%, and the catalog-order fill hides `notion-create-pages` on turn 0. Any result from this arm
measures that defect, not the design. **No verdict. The gate was not run, and nothing was written to the
improvement ledger.**

The 8 runs agree with the spike. They are not evidence:

| Arm | Runs | Pass | Turn-1 tools | Mean input tokens per turn | Budget-hidden turns |
|---|---|---|---|---|---|
| on | csf-report#0, csf-update#0, csf-comment#0, csf-report#1 | 0/4 | 11 (no `notion-create-pages`, `notion-update-page` or `notion-create-comment`) | about 2.8K-3.9K | every turn |
| off | csf-report#0, csf-update#0, csf-comment#0, csf-report#1 | 0/4 | 38 | about 11.9K-18.5K | 0 |

Every on-arm run ended `success` with no write call: the needed write tool was never on the wire. The
off arm failed the mirror way. Its turn-1 surface (`csf-update#0`, `csf-report#0`) had 38 tools, all
Notion (2 of the 40 cut), and neither local data tool (`coin-price`, `market-search`). qwen3:4b then
invented values and wrote them: `notion-update-page` with `SOL: 123.45 USD, ADA: 0.56 USD`, and a report
with `BTC $10,500.25`. The grader failed both runs correctly (a fabricated write). The trigger trace
offered its data tools (the builtins `web-search` and `crypto-price`) first. Here the data tools are
`defineTool` tools next to 40 MCP tools, and the pre-87ab67ab3 surface dropped them. Not yet diagnosed:
a surface cap, MCP-first ordering, or a lazy prune. It is a pre-existing surface behavior of the baseline
and worth its own finding (owner: kernel-warden or tools-warden).

**Contamination (timing only).** The C9 calibration spike called Ollama at 00:44:03-00:44:26 with
`keep_alive: "20s"`, not 0, and loaded cogito:8b and then bonsai-2:27b. This fell in the gap between
chunk 1 (ended 00:43:43) and chunk 2 (started 00:44:30), so no call overlapped a cell. It did evict
qwen3:4b: `off csf-report#0` paid a cold reload at 00:44:32. The Ollama log also shows untraced concurrent
`/api/chat` calls (00:42:49, 00:43:28, 00:43:42-43) during `on csf-update#0` and `on csf-comment#0`.
They could be another session or an untraced side call of the run itself; this is not established. The
preflight did not check Ollama residency before chunk 2. The helper now waits until Ollama holds only
the model under test.

Raw data: `runs.jsonl`, `chunks.log`, `preflight.log` in
`2026-12-01-context-starvation-ablation/`; traces in `~/.cache/ra-ablation-csf/traces/` (not durable).

## To resume (after kernel-warden's budget-unit fix lands)

1. Rebuild both arms on the new HEAD: the `on` worktree at the fix commit; `off` = the same commit with
   87ab67ab3 and the fix reverted (or the fix's own switch, if it adds one). Re-run `bun install` and
   `turbo run build --filter=...@reactive-agents/runtime` in both, and re-check `import.meta.resolve`.
2. Amend this pre-registration with the new sha and arm definitions. Move `runs.jsonl` to
   `runs-void-87ab67ab3.jsonl` so the driver starts fresh. Bench, fixture, tasks, k, tiers and the
   decision rule stay as registered above.
3. Before the first counted cell, run one zero-token check per arm: print turn-1 `toolSchemaNames`.
   Both arms must offer `coin-price` and `market-search` on turn 1. Otherwise the off arm loses for a
   reason unrelated to 87ab67ab3 (the surface drop above), and the A/B measures that drop. If it still
   drops them, record it as a finding and ask the parent whether to put the data tools on a
   builtins-equivalent path. Do not change the task mid-registration.
4. Run the chunks (`on`/`off` alternating), then
   `bun packages/benchmarks/src/context-starvation-ablation.ts report --in .../runs.jsonl --out .../session-report.json`
   and the gate command above.
