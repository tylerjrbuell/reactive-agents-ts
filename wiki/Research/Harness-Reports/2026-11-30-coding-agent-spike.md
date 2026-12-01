---
type: harness-report
status: complete
created: 2026-11-30
tags: [harness, spike, coding-agent, ollama-launch, local-models, gap-census]
---

# Coding-agent spike: which gaps do real runs hit? (2026-11-30)

Spike-before-build census for [[../../Planning/Implementation-Plans/2026-11-30-coding-agent-on-harness]]. We ran five realistic coding tasks through today's harness the way a user would (`rax run`) on local Ollama. Each failure or friction was mapped to the plan's gap table (1-9) or to a new gap. Zero framework code was changed.

## Headline

- **2 of 30 main-matrix runs pass.** By model: qwen3:4b 2/10, cogito:8b 0/10, qwen2.5-coder:7b 0/10.
- **23 of 28 failures are reported by the harness as `status=success`** (exit 0, verifier `final-answer: N checks passed`). `rax-diagnose cause` repeats that verdict (`cause=none`). The harness cannot tell a coding agent's false success from a real one.
- **qwen2.5-coder:7b never executes a tool (0/10).** It is the coding model an `ollama launch` user would pick. It gets the text-parse driver (0 tool schemas on the wire) and replies in the exact `<tool_use>` markup the harness teaches it. The reply is never executed: the run ends with the markup as the "answer". The parser handles that exact reply in a zero-token repro, so this is a wiring defect, not a model limit.
- The plan's build order (5, 3, 2, 4, 6) does not match what the runs hit. Gaps 3, 6, 8 and 9 hurt 0 runs. Three gaps not on the list hurt 26 of 30 failures.

## Setup

- **Fixture** (throwaway, session scratchpad, git-initialized): `shopkit`, a small TS package with bun tests. Modules: `src/paginate.ts`, `src/strings.ts`, `src/cart.ts` + `checkout.ts` + `report.ts`, `src/pricing/{constants,tiers}.ts`, and `src/legacy/inventory.ts` (430 lines, target at line 296). Fresh copy per run. The template is green; task 1 injects its bug in a commit.
- **Agent** (`rax run --agent agent.json --trust-file --events jsonl "<task>"`). `rax run` has no flags for workspace or shell, so an AgentConfig file supplied them:
  `{"provider":"ollama","model":M,"tools":{"builtins":["file-read","file-write","file-edit","list-directory","grep"],"terminal":{"additionalCommands":["bun","git"]},"workspace":<copy>}}`.
  No approval policy, so nothing is gated (auto-approve). The model was told nothing else; framework defaults applied (reactive strategy, `maxIterations` 8, `calibration.mode: skip`).
- **Models:** qwen3:4b and cogito:8b at n=2 per task, plus qwen2.5-coder:7b at n=2 (time allowed). One cell at a time, foreground, `timeout 590`.
- **Tasks and graders.** Graders were written before any run and validated on the pristine fixture (5/5 FAIL) and on reference solutions (5/5 PASS):

| Task | Prompt (abridged) | Grader (all deterministic) |
|---|---|---|
| t1 fix failing test | "The test suite is failing. Run the tests, find the bug (do not change the tests), fix it" | original suite green; `tests/paginate.test.ts` unchanged |
| t2 add fn + test | add `truncate(s, max)` to `src/strings.ts` (exact spec), add tests, suite passes | suite green; hidden spec test green; agent test mentions `truncate`; original strings tests green (regression guard) |
| t3 rename across 3 files | rename `computeTotal` to `calculateTotal` everywhere | no `\bcomputeTotal\b` left; new name in all 4 files; suite green |
| t4 read-only locate | where is the gold-tier discount computed, what value, which file/function; do not modify | answer names `tiers.ts`, `tierDiscount`, `0.15`/`15%`; `git status` clean |
| t5 edit near line 300 of a 430-line file | perishable items use 3x `minStock`, others 2x; change nothing else | suite green; hidden test green; original inventory tests green; file ≥425 lines; ≤20 changed lines |

**Instrument fault found and fixed mid-run (mine).** The first t2 grader had no regression guard. qwen3:4b's `file-write` deleted `slugify`/`capitalize` and their tests, and the suite stayed green, so the cell graded PASS. I added the "original tests still pass" guard to t2/t5, re-validated both controls, and regraded that one cell to FAIL. No other cell had run t2 yet.

## Per-cell results

`status` is the harness's own `run-completed.status`. "mutating ok" counts successful `file-edit`/`file-write` calls. "test runs" counts shell calls containing the word `test`, attempted or blocked (e.g. `make test`). Traces live under `~/.reactive-agents/traces/`.

| cell | grade | harness status | iters | tool calls ok/fail | mutating ok | test runs | trace |
|---|---|---|---|---|---|---|---|
| qwen3_4b-t1-r1 | FAIL suite-red | success | 2 | 0/1 | 0 | 0 | `01M8QJ23JFJM5G6YD48FH2W66A.jsonl` |
| qwen3_4b-t2-r1 | FAIL regression (clobbered file) | success | 2 | 2/0 | 2 | 0 | `01M8QJ4Z5NVG5FM3NXWETAPSW5.jsonl` |
| qwen3_4b-t3-r1 | FAIL old-name-left | success | 2 | 1/0 | 0 | 0 | `01M8QJ657HJK3VYXGN8594VC9N.jsonl` |
| qwen3_4b-t4-r1 | FAIL no-value no-func | success | 2 | 1/0 | 0 | 0 | `01M8QJ8WW4NR1NYKBT2WSFXZFK.jsonl` |
| qwen3_4b-t5-r1 | **PASS** | success | 3 | 2/0 | 1 | 0 | `01M8QJADWG1C98Y9V7BEB8PS18.jsonl` |
| qwen3_4b-t1-r2 | FAIL suite-red | success | 1 | 0/0 | 0 | 0 | `01M8QJCBYPV2HS2W9JF35574YK.jsonl` |
| qwen3_4b-t2-r2 | FAIL suite-red | success | 3 | 4/0 | 2 | 0 | `01M8QJD0NX500M0X4Q308D201J.jsonl` |
| qwen3_4b-t3-r2 | FAIL old-name-left | success | 2 | 0/2 | 0 | 1 (`make test`, blocked) | `01M8QJFEGBYYHNTKKKB411MYWK.jsonl` |
| qwen3_4b-t4-r2 | FAIL no-file no-value | success | 2 | 1/0 | 0 | 0 | `01M8QJH8ZDBEFQSGA0T6D6M8CN.jsonl` |
| qwen3_4b-t5-r2 | **PASS** | success | 3 | 2/0 | 1 | 0 | `01M8QJJ07QTZJ2BP1MNQR8N0SE.jsonl` |
| cogito_8b-t1-r1 | FAIL suite-red | failure | 2 | 0/5 | 0 | 0 | `01M8QJKKB3T2C12XEFQ49F89JF.jsonl` |
| cogito_8b-t2-r1 | FAIL hidden-red | failure (tool_call_unresolved) | 2 | 0/0 | 0 | 0 | `01M8QJKWB0ZXC562VAZJV43WNM.jsonl` |
| cogito_8b-t3-r1 | FAIL old-name-left | success | 3 | 0/4 | 0 | 0 | `01M8QJM4G5HG20050J0Y5X8WK9.jsonl` |
| cogito_8b-t4-r1 | FAIL no-file | success | 1 | 0/0 | 0 | 0 | `01M8QJMPZA40BQX59ZF7K7QY0X.jsonl` |
| cogito_8b-t5-r1 | FAIL hidden-red | success | 3 | 0/0 | 0 | 0 | `01M8QJMS2Y9P0D84TM50EQ0E3B.jsonl` |
| cogito_8b-t1-r2 | FAIL suite-red | success | 2 | 0/0 | 0 | 0 | `01M8QJN029HKZ1FZSB8H9E499G.jsonl` |
| cogito_8b-t2-r2 | FAIL hidden-red | success | 1 | 0/0 | 0 | 0 | `01M8QJN5MAMW9F9BB35A92HC6A.jsonl` |
| cogito_8b-t3-r2 | FAIL old-name-left | success | 3 | 0/2 | 0 | 0 | `01M8QJNAE30AJ6FPV0WYR7NAFR.jsonl` |
| cogito_8b-t4-r2 | FAIL no-file | failure (shallow-giveup) | 2 | 0/0 | 0 | 0 | `01M8QJNMPPEV2P9YC1KQVBT4HA.jsonl` |
| cogito_8b-t5-r2 | FAIL hidden-red | failure (tool_call_unresolved) | 2 | 0/0 | 0 | 0 | `01M8QJNQSZKDPTFFPQ8K1AEAQY.jsonl` |
| qwen2.5-coder_7b-t1-r1 | FAIL suite-red | success | 1 | 0/0 | 0 | 0 | `01M8QJP9B0W55SQJ8MEXWN1YBN.jsonl` |
| qwen2.5-coder_7b-t2-r1 | FAIL hidden-red | killed at 590 s (exit 124, 675 s wall) | 0 | 0/0 | 0 | 0 | `01M8QJPQH9ADVR8A6A5093FATK.jsonl` |
| qwen2.5-coder_7b-t3-r1 | FAIL old-name-left | success | 1 | 0/0 | 0 | 0 | `01M8QKBAYSM103WAM55EA8P3T5.jsonl` |
| qwen2.5-coder_7b-t4-r1 | FAIL no-file | success | 1 | 0/0 | 0 | 0 | `01M8QKBDS9N42EHKYX8DKWKDT8.jsonl` |
| qwen2.5-coder_7b-t5-r1 | FAIL hidden-red | success | 1 | 0/0 | 0 | 0 | `01M8QKBFES95D2RPPJPPD2J8MV.jsonl` |
| qwen2.5-coder_7b-t1-r2 | FAIL suite-red | success | 1 | 0/0 | 0 | 0 | `01M8QKENZW4101MB9WF2MJZQ19.jsonl` |
| qwen2.5-coder_7b-t2-r2 | FAIL hidden-red | success (46 KB repetition as answer) | 1 | 0/0 | 0 | 0 | `01M8QKF4925NV5QTXJV377ZDMW.jsonl` |
| qwen2.5-coder_7b-t3-r2 | FAIL old-name-left | success | 1 | 0/0 | 0 | 0 | `01M8QKEQCG917B7SCV6HTPAQM0.jsonl` |
| qwen2.5-coder_7b-t4-r2 | FAIL no-file | success | 1 | 0/0 | 0 | 0 | `01M8QKES93VS5E1AF33BMDNQ3Z.jsonl` |
| qwen2.5-coder_7b-t5-r2 | FAIL hidden-red | success | 1 | 0/0 | 0 | 0 | `01M8QKETTG3FPH5ED84EC14JNS.jsonl` |

**Exploratory side arm** (qwen3:4b, `tools.disclosure: "all"`, t1/t2/t5, n=2): t1 2/2 PASS, t2 0/2, t5 2/2 PASS. Traces: `01M8QKKYCX075WP869AE42RS7X`, `01M8QKS6KE907FANEK7FPYRZH5`, `01M8QKZDS66MV9JPHBT5NSV9XB`, `01M8QM4DH3YRVT00HPZ0N0FD2F`, `01M8QMF9KXGE19RRBM4YJ9FJKD`, `01M8QMP9BP5HR5RHADXAZR3CJG`. **This arm changes two things at once:** it drops the `recall` meta-tool and adds a RULES block to the system prompt ("Do NOT fabricate data", ...). It is not an ablation, and nothing should be built on it. It is the only place a model listed files, read `package.json`, ran `bun test` (before editing, to find the failure) and fixed the bug. That happened on both t1 runs. **No run in the whole spike re-ran the tests after an edit.**

## What the runs hit

### New gaps (not on the plan's list)

**N1: False success. The completion gate accepts an action task with no action, or with claims the ledger contradicts.** Generic: any agent whose deliverable is a side effect. Examples:
- qwen3 t1-r2 made zero tool calls and announced a fix to a nonexistent `math_utils.go`.
- qwen3 t1-r1's only call (`pytest`) was refused, then it "fixed" a nonexistent `src/calculate.py`.
- qwen3 t3-r1/r2 grepped every call site, then wrote instructions for the user instead of editing.
- qwen3 side-arm t2-r2: its `file-edit` on `src/strings.ts` failed, and it then said "successfully added to `src/strings.ts`".
- cogito t5-r1: "I cannot directly modify the file on your system."

Every one exited 0 with the verifier at `11 checks passed` and `deliverable_decision=pass (verified)`. The kernel had the evidence to reject them: the ledger showed zero successful mutating calls, or only failed ones. Anchors: `packages/reasoning/src/kernel/capabilities/verify/` (terminal verify gate) and the shared terminal path (`strategy-terminal-decision.ts`, AGENTS.md pitfall 12).

**N2: Text-form tool calls are not executed.**
- qwen2.5-coder:7b gets `toolsShipped: []` on every call; the text-parse driver is chosen at `packages/tools/src/drivers/select-driver.ts:55`. The system prompt teaches `<tool_use>\ntool: <name>\n<param>: <value>\n</tool_use>`, and the model replies in exactly that form (trace `01M8QKBDS9N42EHKYX8DKWKDT8`, `llm-exchange.response.content`). The kernel then records `exit_gate accept llm_end_turn` and makes the markup the final answer.
- Zero-token repro: `parseAssistantToolCalls(<that reply>, surface)` returns `_tag: "parsed"` with a `grep` call (`packages/tools/src/tool-calling/assistant-text-parser.ts:422`). The parser works; the reply never reaches it, or reaches it with an empty surface.
- Hypothesis for the owning warden to confirm: in text-parse mode the turn resolver is absent or gets an empty surface. If `resolver === undefined`, `resolveAssistantTurn` returns `proseMeta` (`packages/reasoning/src/kernel/capabilities/reason/assistant-turn.ts:234`; call site `normalize-think-response.ts:281`). If the surface is empty, the parser short-circuits at `assistant-text-parser.ts:426`.
- cogito:8b gets native tools (7 shipped) but often writes calls as fenced prose ("```bash grep -rn gold```", "I'll use the grep tool"). Sometimes the unresolved-call guard catches it (t2-r1, t5-r2: honest failure). Sometimes it ends as `success` (t4-r1, t2-r2, t1-r2).

**N3: No workspace orientation.** The system prompt holds date, platform, a one-line persona and the goal. It has no project type, file tree or test command. Models guessed the ecosystem in about 10 runs:
- `pytest` and an invented `src/calculate.py` (qwen3 t1-r1)
- Go (qwen3 t1-r2)
- `make test` (qwen3 t3-r2 and side-arm t1)
- `npm test` (coder t1)
- `python -m pytest`, `src/main.py`, `/path/to/project`, `glob: "*.py"` (cogito t1-r1, t1-r2, t3-r1, t3-r2)

The side-arm t1 runs recovered only after reading `package.json` themselves. Generic: any agent given a workspace needs it described: cwd, top-level listing, detected manifest and scripts. It is adjacent to gap 4 (project-instructions loader) and to a cheap slice of gap 9 (repo map). The fixture had no AGENTS.md, so gap 4 itself was not exercised.

**N4: Runaway generation after `max_tokens`.** coder t2 r2: the first call stopped at `max_tokens` (1200). The follow-up call was sent with `maxTokens: 32090` and produced 13,521 tokens of degenerate repetition, which became the final answer (46 KB). r1 hit the same pattern and was killed by `timeout`. SIGTERM ("stop gracefully") took about 85 s to end the process (590 s budget, 675 s wall). Generic: no repetition detector on the stream, and the output budget expands to near the whole context after one truncation.

**N5: Shell refusal guidance contradicts the allowlist.** The `find -exec` block says "pipe to xargs instead", but `xargs` is opt-in and was not granted (qwen3 t3-r2). The allowlist message lists `bun` both as allowed and as "requiring developer opt-in" (qwen3 t1-r1). Small, but it hurt the one run that tried a project-wide rename via shell.

### Plan gaps (1-9)

- **Gap 2 (edit-verify loop).** 10 runs edited files (4 default, 6 side-arm); **none re-ran the tests afterwards**, even when the prompt said "make sure the tests pass". 2 failed for that reason: wrong agent-written test (qwen3 t2-r2), red suite after rewrite (side-arm t2-r1). The only runs that ran `bun test` at all (side-arm t1, both before editing) passed. In the default arm, `shell-execute` was on the wire (7 tools shipped, `provenance: user`), so the models could have run tests and chose not to. A verify-command contract would also have turned N1's false successes into honest failures on t1/t2/t3/t5.
- **Gap 5 (file-tool ergonomics).** 7 runs touched; 2 failures primarily from it:
  - No append/insert edit. To add one function, models rewrote whole files with `file-write` (qwen3 t2-r1 deleted two functions and their tests; t2-r2; side-arm t2-r1) or re-typed the whole file as `oldText`.
  - `oldText` mismatch from quote style (`"` vs `'`), not whitespace (side-arm t2-r2). A whitespace-only heal would not have caught it.
  - `grep` with a file `path` fails with `ENOTDIR` (side-arm t5 r1 and r2; recovered via `file-read`).
  - No multi-file rename path once `find -exec sed` is blocked (qwen3 t3-r2).
  - Line-range read was **not** needed: the 430-line file (14.8k chars) fit in the first `file-read`, and both t5 default runs passed.
- **Gap 7 (settings / CLI flags).** Hit at setup, in every run. `rax run` has no `--workspace` or `--terminal`, so an agent file plus `--trust-file` was required. Not an outcome cause.
- **Gap 1 (interactive UI).** Not exercisable headless. One data point: the 85 s graceful-stop latency during runaway generation (N4) would also be the Esc-interrupt latency.
- **Gap 3 (undo).** 1 run would have benefited after the fact (qwen3 t2-r1 clobber). Recoverable with git; it is not a cause of failure.
- **Gaps 4, 6, 8, 9.** 0 runs hurt. Runs were short (≤7 iterations, no context pressure), and no shell command was long-running. Gap 4 is untested, since the fixture had no AGENTS.md.

## Ranked tally: gap and runs it hurt

Primary cause, one per failing run (30 failures = 28 main + 2 side-arm):

| Rank | Gap | Runs hurt (primary) | Runs touched (any) | Owner (by anchor) |
|---|---|---|---|---|
| 1 | **N2** text-form tool calls not executed | **13** (coder 10, cogito 3) | 17 | kernel-warden / tools-warden |
| 2 | **N1** false success accepted by the completion gate | **9** | **25** runs report `success` while graded FAIL | kernel-warden (terminal verify gate) + eval-warden |
| 3 | **N3** no workspace orientation | **4** | ~10 | runtime-warden (with gap 4) |
| 4 | **Gap 2** edit-verify loop | 2 | 10 (all 10 edited runs skipped a post-edit test) | runtime-warden + eval-warden |
| 5 | **Gap 5** file-tool ergonomics | 2 | 7 | tools-warden |
| — | N4 runaway generation | 0 primary (both are N2 runs) | 2 | llm-provider / kernel-warden |
| — | N5 contradictory shell guidance | 0 primary | 2 | tools-warden |
| — | Gaps 1, 3, 7 | 0 | 1, 1, all (setup) | — |
| — | Gaps 4, 6, 8, 9 | 0 | 0 | — |

## Top 3 to build first

1. **Fix N2: the text-parse path must execute taught-markup calls.** This is a wiring defect with a zero-token repro, not a new primitive. It alone moves qwen2.5-coder:7b from 0/10 runs that act to runs that act at all. qwen2.5-coder is the model an `ollama launch` coding user is most likely to pick. Pin it red-on-cut: a scenario where the text-parse driver gets a `<tool_use>` reply must produce a `tool-call-start`.
2. **N1 + the contract half of gap 2: a grounded completion gate.** Generic (any side-effect deliverable): an action task that ends with zero successful mutating calls, or whose claims are contradicted by failed results, is not `success`. An optional builder-declared verify command (`bun test`) becomes a terminal gate whose failure feeds back into the loop. Evidence: 25 false `success` reports, and 0 of 10 editing runs checked their own work. It belongs in the shared terminal path (pitfall 12), not per strategy, and needs an ablation-warden lift check before default-on.
3. **N3: workspace orientation at run start.** Generic for any workspace agent: cwd, a bounded top-level listing, detected manifests and their scripts (e.g. `package.json` `"test": "bun test"`). It removes the pytest/make/npm/python guessing seen in about 10 runs. Build it next to gap 4's AGENTS.md loader as one "workspace context" primitive.

Gap 5 comes next (append/insert edit, `grep` on a file path, quote-tolerant `oldText` heal), then the post-edit feedback half of gap 2. Gaps 3, 6, 8 and 9 have no evidence yet; do not build them ahead of the above.

## Surprises and instrument notes (instrument first)

- **Grader hole (mine)**, described in Setup; fixed and the one affected run regraded.
- **`tool-surface-resolved` disagrees with the wire.** In default-arm t2/t4/t5 the event says `shell-execute: hidden: lazy-undisclosed`, but `wire-request.toolsShipped` includes `shell-execute` on the first call. I first read this as "shell pruned for coding tasks" and retracted it after checking the wire. Producer: `packages/reasoning/src/kernel/capabilities/reason/tool-surface.ts:633` (kernel-warden). The trace consumer should prefer `wire-request.toolsShipped` for what the model saw.
- **`llm-exchange.messages[].content` is capped at 2000 chars in the trace.** I could not confirm from the trace what the model saw of the 14.8k-char file on its first read. The exact `oldText` match implies it saw all of it. Worth a `packages/trace` note: the cap is invisible in the record.
- **`rax-diagnose cause` inherits the harness verdict.** It reports `cause=none` for 23 graded failures. That is correct as a description of how the run ended, but `diagnose` has no signal for "action task, zero successful mutations". A cheap attribution rule would flag N1 from the trace alone. This is my instrument; candidate for a follow-up.
- **qwen3:4b quits early.** Default-arm runs end at iteration 1-3. After the first tool result the kernel injects "If you have what you need from the results above, give your final answer now", and the model takes it. This is not counted as a gap, since this spike cannot separate model from nudge. Flagged for the ablation-warden.
- **`calibration.mode: skip`** in `rax run`'s run-started config, for all three models. cogito/coder may behave differently with calibration on. Not tested.

## Caveats

n=2 per cell (Bernoulli; per-model rates have ±30pp noise). Local small models only, one tiny fixture, terse prompts, no AGENTS.md. The side arm confounds two variables. Gap counts are judgment calls from reading each trace; every judgment cites its trace above. Fixture, graders and scripts lived in the session scratchpad and are not durable; the prompts and grader rules above are sufficient to rebuild them.
