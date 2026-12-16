---
type: audit
status: active
created: 2026-12-15
tags: [agents, tokens, efficiency, tooling, wardens]
---

# Agent token-efficiency audit (2026-12-15)

What coding agents (Claude Code main threads and warden subagents) spend in this repo, ranked by estimated tokens, and what was fixed. Aggregates only: no transcript content, session ids or command text.

## Method

- **Source:** Claude Code transcripts under `~/.claude/projects/*reactive-agents-ts*` (16 dirs: the main checkout, its `.claude/worktrees`, and Orca worker worktrees), 1,753 JSONL files, subagent transcripts included. Read locally by throwaway scripts outside the repo.
- **Window:** records timestamped 2026-11-15 to 2026-12-15 (30 days): 46 main sessions, 1,351 subagent sessions, 63,417 model calls (11,325 main, 52,092 subagent).
- **Tokens:** each assistant message's `usage` (input + cache read + cache creation + output), counted once per message id. Text sizes are converted at **chars / 4** (an approximation, not a tokenizer count).
- **Per-call cost of a file that is always loaded:** its tokens × the model calls that carry it. Claude Code attaches root `AGENTS.md`, `.claude/rules/behavior.md` and the user's auto-memory `MEMORY.md` to every session, subagents included (1,398 `AGENTS.md` attachments ≈ 1,397 sessions), and every later model call re-sends them as part of the cached prefix.
- **Residency of a tool result:** its tokens × the model calls left in that transcript before the next compaction.
- **Cache weighting:** 97% of all tokens were cache reads (8.69B of 8.95B). Figures below are **raw** tokens. A cache read is billed at about 0.1× an input token on the API; whether and how subscription quotas weight cache reads could not be verified here, so the raw figure is the upper bound and about a tenth of it is the cost-weighted figure.
- **Reproduce:** `bun run repo session-stats --all-dirs --since 2026-11-15 --json` gives hook denies by rule and token totals across every worktree's transcripts (added with this audit). Its `--since` keeps whole files modified on or after the date, so it counts older records in those files too: 86,223 model calls and 1,176 denies, against 63,506 calls when records are filtered by their own timestamp (0.14% from this audit's 63,417). The ranking scripts were throwaway. **Only the call count reconciles.** The shipped command's token totals and denials-by-rule are mtime-filtered, so they differ from this note's timestamp-filtered figures. A re-run on 2026-12-15 (after the note's data was cut) gave 86,545 calls and 1,178 denies; by rule 574 `no-scripted-edit`, 367 `no-piped-test`, 100 `no-shell-append`, 127 `no-shell-grep-repo` (note: 385, 177, 100, 71); cache read 12.50B, cache creation 276M, output 64.9M (note: 8.69B, 206M, 47M). Use the note's figures as measured by its scripts, and the command for trends once `--since` filters by record timestamp (Proposed 9).

## Totals (30 days)

| Measure | Value |
| --- | --- |
| Tokens, all sessions | 8.95B (cache read 8.69B, cache creation 206M, output 47M, uncached input 0.13M) |
| Main threads / subagents | 2.85B / 6.10B (68% in subagents) |
| Context per model call | mean 140k, p50 111k, p90 271k tokens |
| Tokens per session | p50 1.9M, p90 11.8M |
| Subagent tokens by type | cortex-warden 1.53B, kernel-warden 1.22B, harness-warden 1.04B, runtime-warden 0.70B, docs-warden 0.69B, all others ≤ 0.17B each |
| Tool calls | Bash 48,962, Edit 25,439, Read 4,812, Write 3,617, Agent 1,344, Playwright 1,309, Grep 5 |

## Findings, ranked by estimated raw tokens per 30 days

1. **Warden subagent runs: 6.10B (68%).** Each dispatch starts a fresh context. It loads the always-loaded files, the warden prompt (5–14 KB), then reads the code again. This is the biggest sink, but cutting it is a structural choice about how wardens are dispatched, so it goes to the owner (see Proposed).
2. **Always-loaded instruction files: about 620M (6.9% of all tokens).** Measured per call: root `AGENTS.md` 5,397 tokens (21,587 chars), user auto-memory `MEMORY.md` 3,839, `.claude/rules/behavior.md` 535; together 9.8k tokens × 63,417 calls. `AGENTS.md` alone is about 342M. **Fixed in part, see below.**
3. **User-level hook injections: about 414M of residency.** These are hook outputs that Claude Code attaches to the context and that stay for the rest of the session. All of it comes from user-level plugins, not this repo:
   - caveman: about 373M in total. Its per-prompt reminder is about 413 chars × 3,347 prompts. Its SessionStart text is about 2.7k chars. It also adds about 4.2k chars to each of 1,333 subagent starts.
   - superpowers: SessionStart text of about 3.4k chars, about 41M.
   - A Stop hook that prints about 300 chars: 24M.

   This repo's own hooks inject very little. The `tools/repo` pre-bash notes are about 185 chars, 2M in total, and the `settings.json` PostToolUse checks are short. This finding goes to the owner (see Proposed).
4. **Large tool results staying in context: about 214M.** 601 results of 20k+ chars, each re-read by every later call. The worst are whole-file Reads of large sources (up to 50k chars) and Playwright snapshots. The habit is already covered by `bun run repo outline` + a ranged Read, and 2,686 of about 4.8k Reads were ranged. No deterministic fix in this PR.
5. **`apps/cortex/AGENTS.md` auto-attached on touching a Cortex file: about 118M of residency.** Claude Code attaches a nested `AGENTS.md` once a tool touches a file below it. In the window this happened 139 times (130 in subagents), about 36.9k chars each. The file is 150 KB, so the attached copy is most likely cut off and the later sections (pitfalls, change map, key paths) never arrive. On top of that come 218 explicit shell reads in 94 transcripts (8M). The file has 234 lines; 5 lines are over 8k chars and the longest is 14.7k, which defeats ranged reads. cortex-warden is also told to read it at spawn.
6. **Hook-denied tool calls: about 103M.** There were 735 denials. Each denied call is one model call (mean context 140k) that does nothing. 677 (92%) were in subagents. By rule: `no-scripted-edit` 385, `no-piped-test` 177, `no-shell-append` 100, `no-shell-grep-repo` 71. Only 83 (11%) repeated a rule already denied in the same transcript, so most are a fresh warden's first attempt. After a denial the next call is usually the right tool (`no-scripted-edit` was followed by `Edit` 279 times and by another scripted edit 6 times). Subagent denials per 1k tool calls were 13.5 and 12.3 in the weeks of 11-09 and 11-16 (the repo rules were added to every warden primer on 11-17), then 5.9 and 8.6 in the weeks of 11-30 and 12-07. The week of 11-23 has no data, and task mix is not controlled, so this is not evidence that the primer caused the drop. **Deny text sharpened, see below.**
7. **Skill and agent listings in main threads: about 40M.** The repo's 28 skill descriptions are 1,829 tokens and the 17 warden descriptions are 1,740 tokens (chars/4 of each name + description; re-derived within ±1%), × 11,325 main-thread calls. Most of the attached skill listing (about 32k chars per session) is user-level plugins, not this repo.
8. **Re-reading documents already in context: about 36M of residency.** `.agents/MEMORY.md` (34.6k chars, though it calls itself an index) accounts for 29M across 13 transcripts. Root `AGENTS.md`, which is already attached, was shell-read 94 times in 48 transcripts (7M).
9. **Search before reading: not proven waste.** 1,775 runs of more than 3 consecutive search calls before a Read or Edit (15,431 calls). `/usr/bin/grep` ran 11,757 times, `bun run repo find` 457 times. Intent classification is regex-approximate. "Find the tests for X" matched 3,215 calls, but a private sample of 37 showed only 4 that were real test discovery (about 11% precision). A test-lookup command is therefore not justified by this data.
10. **Command hunting: negligible.** One "Script not found" in 30 days. Test and build calls mostly use the right command: `repo test` 4,752, `repo verify` 1,543, raw `bun test` 560, `bunx turbo run typecheck` 357.

## Tooling coverage (`bun run repo`)

| Intent | Command today | Gap |
| --- | --- | --- |
| Where is X | `repo find` | none (under-used: 457 vs 11,757 `/usr/bin/grep`) |
| Who owns file Y | `repo scope <file>` | none (owner lookups by grep: 19) |
| Outline / API surface of a package | `repo outline packages/<pkg>/src/index.ts` | none; now named in the moved Per-Layer table |
| Where does a kind of file go | `repo place --kind` | `audit` was missing although `AGENTS.md` listed audits. **Fixed.** |
| Which tests cover Z / affected tests | none | low measured demand (see finding 9); proposed |
| Transcript cost across worktrees | `repo session-stats` read one dir | **Fixed:** `--all-dirs` and token totals |
| Hook deny → next command | every deny names an alternative | `no-scripted-edit` and `no-shell-append` did not name `replace_all`. **Fixed.** |

## Changes in this PR, before and after

| Change | Before | After | Measured effect |
| --- | --- | --- | --- |
| `AGENTS.md` trim: per-package table and debugging table moved to `wiki/Development/Agents-Extended-Reference.md`; storage table replaced by `repo place --kind`; consumer-skill list deduplicated (already in the extended reference); two history clauses cut | 21,744 bytes, 21,587 chars, about 5,397 tokens per call | 18,209 bytes, 18,060 chars, about 4,515 tokens per call | −882 tokens per model call. At this window's 63,417 calls, about −56M raw tokens per 30 days (about −5.6M cache-weighted), plus about −1.2M cache-creation tokens over the 1,398 sessions that attached `AGENTS.md` (882 × 1,398) |
| `AGENTS.md` byte cap test | ≤ 22,000 | ≤ 18,500 | stops the file from regrowing |
| `repo place --kind audit` (placement rule `audit-reports-dated`) | unknown kind | prints the location; new files under an undated `wiki/Research/Audit-Reports*` dir are denied | one fewer failed command per audit |
| Deny text for `no-scripted-edit`, `no-shell-append` | names `Edit` only | names `replace_all` / one `Edit` per site | expected, not measured: the rule matches are unchanged |
| `repo session-stats --all-dirs` + `tokens` | one transcript dir, no tokens | every worktree dir, token totals | makes this audit re-runnable |

## Proposed, needs owner

1. **Warden spawn cost (finding 1).** Measure warden prompt size × subagent calls per warden type, then decide whether small domain edits should stay on the main thread (fewer cold contexts) or whether warden prompts should shrink. This touches warden policy.
2. **`apps/cortex/AGENTS.md` (150 KB; finding 5, about 126M = 118M of attaches + 8M of explicit shell reads).** The "When You Change Cortex" table has grown into a change log, with cells up to 14.7k chars. Claude Code attaches this file whenever a Cortex file is touched, and the attached copy appears cut off. Proposal:
   - Keep the nested `AGENTS.md` to a small index (under about 8 KB).
   - Move the change map into an on-demand file with one short row per area.
   - Change cortex-warden's "Read it at spawn" to read the index only.

   Owner: cortex-warden.
3. **User-level context: auto-memory `MEMORY.md` and plugin hooks.** Both live outside the repo, so the owner decides.
   - `MEMORY.md` costs 3,839 tokens on every call, about 243M per 30 days. Pruning it with `prune-memory` to an index of one-line pointers would save the most of any single file.
   - The caveman and superpowers hook injections come to about 414M (finding 3). The SubagentStart injection (about 4.2k chars × 1,333 subagents) and the per-prompt reminder (3,347 prompts) are the two biggest parts.
4. **`.agents/MEMORY.md` (34.6k chars, "an index").** Prune it to a real index (`prune-memory`). Claims need verifying against the code first.
5. **Project Skills Index in `AGENTS.md` (1,598 bytes).** It duplicates Claude Code's own skill listing, but other agent tools may rely on it, and `skills-valid` plus `tools/repo/tests/agents-md.test.ts` require it. Removing it changes a gate.
6. **`no-scripted-edit` matches outside-repo targets.** A `python3 -` heredoc editing a scratch file outside the repo is denied (seen during this audit). Making the rule path-aware would cut false positives but loosens a hook, so the rule owner decides.
7. **Dispatcher FSM and anti-patterns (about 2.1 KB of `AGENTS.md`).** Only the main thread acts on them, yet every subagent loads them. They could move into the `upward-report` skill behind a pointer. This is warden policy text, so the owner decides.
8. **Test lookup (`repo scope` listing covering tests).** Defer until a sharper measurement shows demand; the current sample is 11% precise.
9. **Small `tools/repo` follow-ups (tooling-warden):** make `session-stats --since` filter records by timestamp, not file mtime; read overrides and warns from every worktree under `--all-dirs` (this PR marks those checks not evaluated there instead); let `repo verify` accept an absolute package dir.
