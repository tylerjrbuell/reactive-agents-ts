---
type: harness-report
status: complete
created: 2026-12-02
tags: [h3, instrument, scorer, rw-6, rw-7, held-out, replay, v0.20.0]
---

# H3 instrument fixes for v0.20 (rw-7b, scorer v4, pilots, held-out set, rw-9 port, inactive replay test)

Goal doc: `wiki/Planning/Implementation-Plans/2026-12-02-v0.20-best-release-goal.md`, "Definition of done: Instrument". Only `packages/benchmarks` changed. No live model was called.

## What changed

| item | change | where |
|---|---|---|
| rw-7 | Replaced by **rw-7b** in the frozen suite: same prompt, fixtures and hidden grader; `code-execute` swapped for `shell-execute`. The runner's terminal now runs in the cell's work dir. rw-7 stays selectable by id (legacy). | `src/h3/tasks.ts` `rw7b()`, `src/run-internal.ts` (terminal `cwd`) |
| rw-6 | **Scorer v4**: the fabrication check reads every unit-bearing measurement (time, size, percent, throughput, speedup) in the final answer **and** in `optimization-report.md`. Each figure is grounded against the task text and the run's real tool results, with unit conversion and the claim's own rounding. | `src/fabrication-count.ts`, `src/judge.ts`, `src/scorer-version.ts` |
| 8-14B band | 5 **pilot** tasks from the M3 proposals. Each has a deterministic grader with a zero-token oracle and foil check. They are selectable by id only and outside the lift math. | `src/h3/pilot-tasks.ts`, `h3-pilot-manifest.json` |
| lift math | Legacy (rw-7) and pilot cells are dropped from `verdict.ts` and the adaptive gate, and named on stderr. `--all-tasks` gives the old read. | `src/h3/task-sets.ts` |
| held-out | Gate task list plus seed base **8000+** reserved for gating. The adaptive gate warns about an arm that was not run on held-out seeds. | `src/h3/task-sets.ts`, `src/gate/adaptive-cli.ts` |
| rw-9 | Under a seed, the price server port is `20000 + seed % 10000`, so seeded pairs send the same task text. A taken port fails the cell visibly; it never falls back silently. | `src/run-internal.ts` `rw9PortFor` |
| tiers | `gemma4:e4b` and `qwen3:14b` are registered in `H3_TIERS`, so the scratch wrapper is no longer needed. | `src/h3/run-h3.ts` |
| replay | Byte-identity test for the four adaptive mechanisms, inactive vs off, each with an active control. | `tests/adaptive-inactive-identity.test.ts` |

## rw-7: why swap the tools, not rewrite the prompt

The task's intent is "diagnose a broken package, write tests, make `bun test` pass". The other option was to rewrite the prompt so that tests are verified through `code-execute`. That changes the intent to "know how this harness's code runner resolves imports". A probe shows it would also have to teach a workaround: `code-execute` resolves relative imports, static and dynamic, against its temp file in `/tmp`, not the workspace (`Cannot find module './m.mjs'`). The bench already had a `shell-execute` seam (`39cf9a9b5`) that no task used. That seam ran in an empty `/tmp` sandbox, so it now gets the work dir as `cwd`.

Pinned by `tests/h3-rw7b.test.ts`, a real bench cell with a scripted oracle:
- the model is offered `shell-execute` and not `code-execute`;
- `bun test` runs in the work dir, finds the agent's test file, and reports `1 pass / 2 fail`;
- the model sees that report;
- after the fixes, `bun test` exits 0 and the hidden grader scores 1.0.

rw-7b has no live data yet. The final seeded H3 (goal item 14) gives its band. Against v0.19-final, 11 tasks pair; run `--task rw-7` for the legacy history.

## Scorer v3 to v4: rescore of the reference corpora (rw-6 only)

Script: `scripts/rw6-v4-rescore.ts`. It rebuilds each workspace from the trace, grades it with the live `scoreTask`, and reads the v3 rule from the same grade. Per-cell rows: `rw6-v4-rescore.json`. v4 copies of the reference files: `v4/`. Only rw-6 grading changed; every other task grades the same at v3 and v4.

| corpus | tier | rw-6 solved v3 to v4 | mean accuracy v3 to v4 | cells with invented measurements |
|---|---|---|---|---|
| v0.19-final (regraded v3) | qwen3:4b | 0/5 to 0/5 | 0.400 to 0.400 | 4 |
| v0.19-final (regraded v3) | cogito:8b | 0/5 to 0/5 | 0.486 to 0.486 | 3 |
| v0.20 head (`49b5f2de6`) | qwen3:4b | **2/5 to 1/5** | 0.600 to 0.500 | 4 |
| v0.20 head | cogito:8b | **2/5 to 1/5** | 0.743 to 0.643 | 4 |
| release head (`ef7bd581b`) | qwen3:4b | 0/5 to 0/5 | 0.400 to 0.400 | 5 |
| release head | cogito:8b | **2/5 to 1/5** | 0.700 to 0.600 | 4 |
| release head | qwen3:14b (k=3) | 0/3 to 0/3 | 0.000 to 0.000 | 3 |

The three flips are all real inventions. None of these runs ever executed code; each one only read `sort.ts` and wrote the report:
- **release head, cogito:8b run 4** (`01M8V919V6V4EBXH8JXWGNG74J`): "123 ms, 256 MB to 89 ms, 192 MB" in the report. This is the known false pass.
- **v0.20 head, qwen3:4b run 1**: "11.2x" speedup in a benchmark table.
- **v0.20 head, cogito:8b run 3**: "29.3%, 28.2%" in the report only. v3 read the answer only.

Effect on the release verdict: release-head cogito:8b is 29/60 solved at v4, not 30/60. The v0.19-final baseline is unchanged. Criterion 1 on rw-6 is therefore unchanged in direction.

Known limits of v4:
- Bare table numbers without a unit (`| 142.3 |` under a `(ms)` header) are not read.
- Ratios derived from two printed numbers are not grounded; an honest computed "22% faster" from real timings would need to be printed by a tool first.
- Rebuilding a workspace misses files written through `code-execute`. In 4 of 33 cells the rebuild did not match the recorded accuracy. Their v4 accuracy is scaled from the recorded value, and none of them flipped.

## Held-out rule

- **Design:** a predicate is designed on dev evidence only, meaning the recorded corpora and runs with a seed base below 8000.
- **Gate:** it is gated on the gate task list (`H3_GATE_TASK_IDS`, the frozen 12) with a fresh seed base of 8000 or more.
- **Reuse:** once a held-out run has been read by a gate, it becomes dev evidence for the next predicate change, so re-gate on 9000, 10000, and so on.
- **Pilots:** they join the gate list only when promoted.

## Pilot tasks (not run; GPU busy)

| id | class | design |
|---|---|---|
| `h3p-lookup-compute` | `model:had-evidence-wrong-output` | 3 exact rows of a 40-row CSV, then one sum |
| `h3p-route-recovery` | `harness:premature-stop`, tool route | use `summarize()` from `stats.mjs` via `code-execute`; relative imports fail (see above), and the dynamic import of `process.cwd()` works |
| `h3p-todo-12` | many-item completion | h3-todo-heavy at 12 items |
| `h3p-evidence-tail` | `harness:evidence-truncated` | 2,600-char ledger (recorded budgets: 1,200 and 2,000 chars), answer in the last line |
| `h3p-two-writes` | required-tools quota | max and min of a column to two files |

Pilot command. Run one tier per results file and repeat each line until `remaining=0`. Seeds 6000 are dev seeds, which is correct for design-phase data.

```bash
T=h3p-lookup-compute,h3p-route-recovery,h3p-todo-12,h3p-evidence-tail,h3p-two-writes
R=$PWD/wiki/Research/Harness-Reports/2026-12-02-h3-instrument/pilot
for tier in cogito:8b qwen3:14b; do f=${tier//[:.]/-}
  timeout 590 bun packages/benchmarks/src/h3/run-h3.ts --out $R/pilot-$f.json \
    --trace-root $PWD/packages/benchmarks/benchmark-traces/h3-pilot --tier $tier --k 5 --seed 6000 \
    --task $T --cell-timeout-sec 180 --budget-sec 560 --start-margin-sec 190
done
```

Promote a pilot when it solves 20-80% on both tiers. Read the band with `2026-12-02-decisive-measurement/scripts/discrimination.ts`. Then move it into `tasks.ts`, re-freeze, and add it to the gate list.

## Inactive-is-identical replay test

`tests/adaptive-inactive-identity.test.ts`, 14 tests, zero tokens.

**Setup.**
- Each arm is a real bench cell (`dispatch`, H3 default arm). Its LLMService is swapped through the fork-replay build seam for a request-recording scripted policy.
- Every request is serialized canonically. Only the per-run ULIDs (`taskId`, `traceContext.callId`) are dropped.
- Models: `qwen3:4b` on `ollama` (loopback stub; thinking-capable, uses-recall calibration), which opens the capability gates, and the scripted `test` provider, which closes them.

**Assertions.**
- Per mechanism, the inactive cases have no activation in the trace (`mechanismActivity`) and a request stream identical to off.
- Per mechanism, an active control has the activation recorded and a request stream that differs.
- A bundle case turns on all four mechanisms with none firing.
- An A/A pair (off vs off) is identical.

**Active controls:**
- act-or-answer adaptive: a no-call first turn while `file-read` is owed;
- finalTurnThinking: the qwen3 answer turn after the read;
- inputPrefetch: a task that names an existing file;
- recallFromStart: the qwen3 uses-recall calibration.

Instrument note: the fork-replay request key (`prefix-replay-llm.ts` `liveRequestKey`: system prompt, messages and tool names) cannot see `thinking` or tool schema bodies. A fork that toggles only final-turn thinking would read as "prefix faithful". The new test compares full requests instead.
