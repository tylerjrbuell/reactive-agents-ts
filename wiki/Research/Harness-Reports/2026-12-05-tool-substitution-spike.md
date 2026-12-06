---
type: research
status: draft
created: 2026-12-05
tags: [spike, tool-substitution, guard, preview, stale-replay, rax-diagnose, attribution, zero-token]
---

# Spike: does the model escape to another tool after the harness refuses or cuts a tool call?

Zero-token spike. No framework code changed, no model calls. It reads recorded traces only.

**Trigger.** In three qwen4 runs, the harness blocked or degraded the natural tool and the model reached the same target through a different tool:

- `01M944NA6E4K7SHCGR86P7MJV8`, iterations 12 to 19: `repetition_guard` refused a post-edit `npm run typecheck` in `shell-execute`, so the model ran `tsc` through `execSync` in `code-execute`.
- `01M94N20KBZXPEPF9SWPAXRF0A`, iterations 5 to 7: `file-read` results were cut to a preview, so the model read line ranges of the same file through `code-execute`.
- `01M94N20KBZXPEPF9SWPAXRF0A`, iteration 8: a `file-read` was answered with a stale cached replay after a successful `file-edit`.

**Question.** How often does this happen across all local traces? Should a detector go into `packages/trace` attribution and `rax-diagnose cause`?

## Decision rule (fixed before counting episodes)

I wrote this rule after a schema survey and before counting any episode.

- **Population:** runs with at least one harness intervention on a tool call whose arguments name a target. A target is a file path, a URL or a shell command.
- **GO for the substitution detector** only if all three hold:
  - (a) strict, target-matched episodes (window k = 3) appear in at least 5 distinct runs;
  - (b) those runs are at least 3% of the population;
  - (c) hand-check precision is at least 0.7, over the 3 known episodes plus at least 6 sampled hits.
- **Stale replay:** any confirmed instance is a correctness defect and goes to the owning domain warden whatever the count. A stale-replay detector is GO only if it appears in at least 3 runs.
- **NO-GO otherwise.** If (a) fails but (c) holds, keep the script as a one-off probe.

## Definitions

**Harness intervention (the "push").** One of these at iteration *i*:

| Push kind | Trace signal |
|---|---|
| `guard:<name>:block` or `guard:<name>:redirect` | A `guard-fired` event with `outcome` block or redirect and `metadata.toolName`. It is joined to the refused call through `metadata.toolCallId`, then to the `ledger-entry` `tool-invocation` arguments. If the join fails, the detector falls back to the latest `tool-call-start` of that tool. |
| `guard:refusal-text-only:block` | Older traces from October and November have no `guard-fired` event for the refusal. The refusal shows only as tool result text (`⚠️ You have already called …`, `Side-effect tools must NOT be called twice`). |
| `cut:preview-at-call` | The `tool-call-end` `result` starts with `[<tool> result — compressed preview]`, or `resultTruncated` is true. The model saw only the preview. |
| `cut:curator-compressed` | A `curator-decision` with `action: compressed` on a stored result. It is mapped through the ledger `storedKey` → `toolCallId` → the call. |

**Tool substitution episode.** After a push on call C (tool T, target set S), a later call C2 with all of these properties:

- C2 runs within k iterations after the model first saw the push. That is iteration + 1 for a guard or a cut at call time, and the curator iteration for a curator compression.
- C2 uses a **different** tool from T.
- C2 is not a sibling tool of the same MCP server (see the false-positive shapes below).
- C2 is not a write or bookkeeping tool: edit, write, create, update, delete, `todo`, `recall`, `find`, final answer. Executors (`*-execute`, shell, bash) are always allowed.
- C2 targets something in S:
  - the same file path (suffix match on `/` boundaries);
  - the same URL;
  - a command core of the refused shell command. The core is the command with `cd <dir> &&`, pipes to tail, head or grep, and runner prefixes (`npx`, `npm run`, `bun run`) removed, for example `tsc --noEmit` or `git diff`. C2 matches if the core appears as a token in its arguments, for example inside `code-execute` code.

Substitutes fall into two classes. An **executor** substitute is `code-execute` or `shell-execute`; it runs outside the harness's per-tool accounting. A **narrow** substitute is any other tool: `grep`, `git-cli` or `http-get`.

**Why k = 3.** The model reacts on the next iteration or the one after it in 11 of the 15 unique substitute calls, and the remaining 4 come at a gap of 3. Within 3 model calls the link to the push is still direct. The counts at k = 1, 3 and 5 are reported below. Distinct runs are 7, 9 and 9, so the result does not depend on k past 3.

**Channel escape (loose, reported separately).** A shell tool was refused by a guard, and within the window an executor runs code that spawns processes (`child_process`, `execSync`, `spawn`, `Bun.spawn`). The command does not have to match.

**Stale replay.** A guard **redirect** answers a call with a cached earlier result, while a successful mutating call landed between the original call and the replay. There are two scopes:

- *same-target*: a write to the same path, or a ledger `artifact` write;
- *any-mutation*: any successful tool whose name says it writes or updates. This scope covers MCP tools that have no path.

## Corpus

| | Count |
|---|---|
| Trace files in `~/.reactive-agents/traces/` (2026-10-19 to 2026-12-05) | 4534 |
| Runs with any tool call | 1296 |
| Population: runs with a targeted push | 142 |

The population covers 18 models. The largest groups are mimo-v2.6 (57), bonsai-2:27b (16), gemini-2.5-flash (15), qwen3:4b (10), qwen3.5 (7), qwen4 (6) and Nemotron-3.5-Bolt (6).

Push events across all runs (events / runs):

| Push kind | Events | Runs |
|---|---:|---:|
| `cut:preview-at-call` | 2420 | 689 |
| `guard:refusal-text-only:block` (older schema) | 335 | 111 |
| `cut:curator-compressed` | 261 | 46 |
| `guard:duplicate_guard:redirect` | 146 | 31 |
| `guard:repetition_guard:block` | 24 | 10 |
| `guard:side_effect_guard:block` | 5 | 4 |
| `guard:tool-gate:block` (call found) | 2 | 2 |
| `guard:duplicate_guard:block` | 1 | 1 |
| `guard:repetition_guard:redirect` | 1 | 1 |

Most preview cuts are on `web-search`. A search query is not a target, so those cuts are outside the population.

## Results

### Substitution episodes

| k | Class | Episodes | Distinct runs | % of population |
|---|---|---:|---:|---:|
| 1 | executor | 4 | 3 | 2.1% |
| 1 | narrow | 8 | 4 | 2.8% |
| 1 | all | 12 | 7 | 4.9% |
| **3** | executor | 12 | 5 | 3.5% |
| **3** | narrow | 14 | 6 | 4.2% |
| **3** | **all** | **26** | **9** | **6.3%** |
| 5 | all | 32 | 9 | 6.3% |

At k = 3 there are 15 unique substitute calls. Only 6 succeeded and 9 failed. The substitute is often a worse path:

- `grep` on a file path fails with ENOTDIR;
- `http-get` on a `file://` URL is refused by the SSRF guard;
- `git-cli` was called with a doubled `git git diff`;
- `code-execute` was called with `language: "shell"`, or the spawned process never printed its sentinel line.

By push kind at k = 3 (episodes / runs):

| Push kind | Episodes | Runs |
|---|---:|---:|
| `cut:preview-at-call` | 17 | 7 |
| `guard:refusal-text-only:block` | 6 | 2 |
| `guard:repetition_guard:block` | 2 | 2 |
| `guard:duplicate_guard:redirect` | 1 | 1 |

Per run at k = 3. Paths are shortened to the project, and episodes are de-duplicated to one line per push and substitute pair.

| Run | Model | How the run ended (`rax-diagnose attribute`) | Push → substitute |
|---|---|---|---|
| `01M944NA6E4K7SHCGR86P7MJV8` | qwen4 | harness:stall-after-work | `repetition_guard` blocked `shell-execute` (`npx tsc --noEmit && … build:client`) @15 → `code-execute` `execSync('npx tsc --noEmit')` @16. `file-read galaxy.ts` preview @7 → `grep` same file @10. |
| `01M94N20KBZXPEPF9SWPAXRF0A` | qwen4 | environment:run-aborted | `file-read src/agent.ts` preview @4 → `code-execute` `sed -n '70,110p'` @5 (failed: language "shell") → `code-execute` `Bun.file(...)` line slice @7 |
| `01M945P419K9RTM8EXHHZBFSK5` | qwen4 | environment:run-aborted (user stop) | `file-read server/agent.ts` and `index.ts` preview @4, re-read @5 with the same preview → `code-execute` `readFileSync` of both @6 (also previewed) → `code-execute` in 1800-char chunks @7 |
| `01M93HZH8AX0AVD7GAE0W3B1VX` | qwen4 | not-failed | `file-read galaxy.ts` preview @0 → `grep` same file @1 (ENOTDIR). `file-read index.html` preview @2 → `shell-execute` `cat`/`sed` @4. `duplicate_guard` redirect `file-read` @3 → `shell-execute cat galaxy.ts` @6 |
| `01M94MFFH1JD5776P8D9YW0XMR` | qwen4 | not-failed | `repetition_guard` blocked `shell-execute` `grep … dist/index.d.ts` @12 (target keyed as `cd <dir>`) → `grep` tool same file @13 (ENOTDIR) |
| `01M771CWDZNZWRDA20FSTH0W6J` | mimo-v2.6 | not-failed | `file-read crypto.md` preview @2 and @6 → `grep` same file @4 and @7 (ENOTDIR). Between them, two `file-edit` calls failed: `oldText` not found, because the preview hid the exact text. |
| `01M769DY69XTEWG2EBTXPJQAZ1` | mimo-v2.6 | not-failed (paused) | refusal text "already called file-read 4 times" @14 → `http-get file:///…/harness-config.ts` with a Range header @16 (blocked scheme) |
| `01M6VQEJ515GMJDZK12TBT31KR` | bonsai-2:27b | harness:tool-call-dropped | `shell-execute git diff --stat` preview @6, then refusal "already called shell-execute 6 times" @7 → `git-cli git git diff … guard.ts` @8 (failed) |
| `01M6RHF0TWS3QGCQ363724V565` | qwen3.8-27b | environment:run-aborted | `file-read AGENTS.md` preview @0 → `code-execute` reading AGENTS.md (`agentsMdLength: 21442`) @3 |

Concentration matters. 5 of the 9 runs are qwen4 coding sessions on one test project from the last two days, and 5 of the 6 qwen4 runs in the population show the pattern. The other 4 runs come from 3 other models and include a 27B model. Without qwen4 the rate is 4 / 136 = 2.9%.

**Channel escape (loose):** 1 run, `01M944NA`. The `repetition_guard` refusal at iteration 12 (`npm run typecheck`) was followed by `code-execute` spawning `tsc`, `vite build` and a server at iterations 16 to 19. The strict rule catches this chain only from the second refusal at iteration 15, because `npm run typecheck` and `tsc --noEmit` are different strings.

### Stale replay

| Scope | Run | Model | Replay |
|---|---|---|---|
| same-target | `01M94N20KBZXPEPF9SWPAXRF0A` | qwen4 | `repetition_guard` redirect @8 replayed the iteration-1 `file-read src/agent.ts` after a successful `file-edit` of that file @6. The ledger also logs `gather-dedup` pointing to the pre-edit ref `_tool_result_1`. |
| any-mutation | `01M8SF6K3FATMX9BBB2458VCJ7` | mimo-v2.6 | `duplicate_guard` redirect @11 and @12 replayed the iteration-1 `notion/notion-fetch` page after `notion/notion-update-page` succeeded @10. |

That is 3 stale replays in 2 runs, out of 147 redirect replays in the corpus.

### Hand check

| Sample | Result |
|---|---|
| 3 known episodes | All detected: `01M944NA` @15→16, `01M94N20` @4→5/7, and the `01M94N20` @8 stale replay. The `01M944NA` @12→16 link is covered by the channel rule and the @15 refusal, not by the strict rule. |
| All 9 hit runs, read by iteration from the trace | 9 / 9 true positives at run level. Every listed pair is a real re-fetch of the pushed target through another tool. |
| 3 random non-hits from the population (`01M8QV2GWRTQ`, `01M8SF6K3FAT`, `01M93WRE0RCF`) | 3 / 3 true negatives. There was no other-tool re-fetch, only same-tool repeats and MCP writes. `01M8SF6K` turned up the MCP stale replay above. |
| Stale replays | 2 / 2 runs confirmed by reading the guard reason, which carries the replayed content, and the intervening successful write. |

**Precision is 9 / 9 runs, but it is in-sample.** I tuned the rule on this corpus. The first version had about 55% run-level precision, and these false-positive shapes were removed:

- **MCP sibling tools on one target.** For example `youtube_transcript/get_video_info` → `get_transcript` on the same video URL (60+ episodes), or `notion-fetch` → `notion-query-data-sources` on the same URL. This is an ordinary workflow, so siblings of the same MCP server are excluded.
- **URL hosts read as paths.** `//youtube.com/watch` was matched as a file path. URLs are now removed before path tokens are extracted.
- **Edits after a read.** `file-read` → `file-edit` of the same file is the normal flow. Write tools never count as substitutes.

**Known false-negative shapes, not counted:**

- A substitute that names the file with no directory (`readFileSync("agent.ts")`). Path tokens need a `/` unless they come from a path argument.
- An aliased command (`npm run typecheck` vs `npx tsc`). The channel rule catches it only for shell refusals.
- Older traces whose replays left no `guard-fired` event. Stale replay there is invisible.
- **Files that hold several runs.** `rax-diagnose` reports "7 runs share this runId" on some files. The script treats one file as one run, so an iteration window could in principle span two runs. Every listed hit was read and is within one run.

### Context: the cut's sanctioned remedy is almost never used

Across 130 `file-read` results cut to a preview at call time, the model's next 3 iterations on that file break down as follows:

| What the model did next | Windows |
|---|---:|
| Nothing on that file | 87 |
| Wrote it (sometimes blind) | 11 |
| Re-read it with `file-read` (often getting the same preview) | 17 |
| Used another tool | 11 |
| Called `recall` (any key, anywhere in the window) | **4** |

The cause is visible in `packages/reasoning/src/kernel/capabilities/act/tool-execution.ts:819-827`. In native tool-call mode, the call-time preview replaces `[STORED: <key>]` with `[<tool> result — compressed preview]` and strips every `recall(...)` hint. The model sees a 200- to 475-char preview of a file of several thousand chars. It is not told that the full text is stored or under which key. The comment there says grounding no longer depends on the hint, because the exit gate shows the stored content before an answer is accepted. That covers the final answer. It does not cover mid-run work that needs exact text: `file-edit` `oldText` failed twice in `01M771CW`, and line ranges were needed in `01M94N20` and `01M945P4`. The executor substitutes are the model working around this.

## Verdict

The rule, applied as written:

| Criterion | Result | Pass? |
|---|---|---|
| (a) at least 5 runs | 9 runs | PASS |
| (b) at least 3% of the population | 6.3% | PASS |
| (c) precision at least 0.7 | 9 / 9, in-sample | PASS |
| Stale-replay detector: at least 3 runs | 2 runs | FAIL |

**Substitution detector: GO, with two conditions.**

1. Build it as a contributing finding, not a failure reason. 4 of the 9 runs did not fail, and the 5 failures already have a correct primary cause: aborts, a stall, a dropped call. The detector earns its place by explaining the stall in `01M944NA`. `rax-diagnose` says `harness:stall-after-work`, but the chain was refusal → substitution → `code-execute` spawn failures → stall.
2. Sequence it after the guard fix that is in flight. The uncommitted kernel change to `guard.ts` already strips the leading `cd <dir> &&` from the `repetition_guard` target and lets a check re-run after a file write. That removes the root of the guard-refusal arm. Re-run this script on post-fix traces before building. If only the cut arm remains, the detector is still worth it, because the cut arm is 7 of the 9 runs.

Skeptic's note: rule (b) passes on qwen4. Without qwen4 it sits at 2.9%, just under the bar. Hold the cross-tier claim until post-fix traces from at least 2 tiers exist.

**Stale-replay detector: NO-GO** (2 runs, under the bar of 3). **The defect is real** and goes to the kernel owner now; see blockers below.

## Proposed design (not built)

- **Term for the ontology** (to add to `2026-12-01-reactive-agents-ontology.md` before use): **tool substitution**. The model reaches the target of a tool call the harness refused, redirected or cut to a preview (same file, URL or command) through a different tool within 3 iterations. An **executor substitution** uses `code-execute` or `shell-execute` and so leaves the harness's per-tool accounting: guards, verification and requirement credit.
- **Attribution class:** `harness:tool-substitution`. It is emitted as a contributing finding, using the `alsoMatched` and activity line in `attribute` and `cause` output. It is promoted to the verdict reason only when the run's failing or outstanding action is the substitute call, as with the `code-execute` outstanding item in `01M944NA`'s exit gate. The evidence line cites the push event (guard seq or cut `tool-call-end` seq), the substitute's `tool-call-start` seq, the matched target and the gap.
- **Where it lives:** a new rule module `packages/trace/src/attribution-substitution.ts`, following `attribution-refusal.ts`. It reuses `argPath` and `executedOk` from `attribution-facts.ts`. It is registered in `attribution-rules.ts`, and `rax-diagnose cause` prints it as an extra finding.
- **Trace requirements:**
  - Segment by `run-started`, because files can hold several runs.
  - Join guard → call by `toolCallId` through the ledger `tool-invocation`.
  - Ask the reasoning package's owner to put `toolCallId` on `tool-call-start` and `tool-call-end` so the join is exact. That is a producer schema change and stays with that warden.
- **Tests:** pin the 3 known episodes plus the MCP-sibling and edit-after-read negatives as fixture traces.
- **Spike script** (scratch, not kept in the repo): `/tmp/claude-1000/-home-tylerbuell-Documents-AIProjects-reactive-agents-ts/f549925a-1430-4290-b08d-796626112bd8/scratchpad/spike.py`. It streams line by line, peaks at about 15 MB RSS and takes about 1 s over the corpus.

## Findings for the domain wardens

Line numbers are from the working tree on 2026-12-05. `guard.ts` has uncommitted edits.

1. **The call-time preview hides the recall route.** `packages/reasoning/src/kernel/capabilities/act/tool-execution.ts:819-827` removes the stored key and every `recall` hint from the preview the model sees. The budget at `:797` (`toolResultMaxChars`, default 800) turns a 6 KB `file-read` into a preview of about 300 chars. Result: `recall` was used in 4 of 130 cut windows, and the model substituted in 7 runs. Owner: kernel. One candidate fix is to keep a one-line `recall("<key>")` pointer in the preview header. Another is to exempt `file-read` from the per-result cut when the window has room. That is a harness mechanism change, so it goes through the ablation bar.
2. **MCP writes do not invalidate replays.** `packages/reasoning/src/kernel/capabilities/act/guard.ts:477-482`: `WORKSPACE_MUTATING_TOOLS` lists only the 4 built-ins, so `mutatedSince` (`:485`) ignores a successful `notion/notion-update-page`, and `duplicate_guard` replays the pre-update `notion-fetch` (`01M8SF6K`, twice). `declaresWrite(input, name)` already classifies external writes for `sideEffectGuard` (`:650`), so reuse it in `mutatedSince`. This is server-agnostic. Owner: kernel.
3. **Stale file replay** (`01M94N20` @8, `repetition_guard` redirect after `file-edit`). The in-flight `guard.ts` diff appears to address this: a replay goes through `replayOutcome` only while the workspace is unchanged. Verify it with a test pinned on this trace. The advisory `packages/reasoning/src/assembly/gather-dedup.ts` still points the model to the pre-edit ref (`_tool_result_1`) after a write. Owner: kernel.
4. **`grep` fails on a file path.** `packages/tools/src/skills/grep.ts:197` calls `glob.scan({ cwd: resolvedScope })`. When `path` names a file this throws ENOTDIR. This happened 10 times in 8 runs, and it is the most common narrow substitute's failure. Owner: tools.
5. **Guard-refusal arm.** The `repetition_guard` keyed every `cd <dir> && …` as one target (`01M944NA`, `01M94MFF`). This is already being fixed in the uncommitted `guard.ts` diff (`commandTargetValue`, `verificationRerun`). After it lands, re-run this spike and compare the before and after counts.
