---
type: pilot-charter
status: active
created: 2026-12-16
expires: 2027-01-15
tags: [wardens, memory, pilot, tooling, provider-agnostic]
---

# Pilot Charter: Provider-Agnostic Warden Memory

Item 24, owner-approved 2026-12-16.

## Problem

Wardens (the bounded subagents in `.claude/wardens.yaml`) are 68% of agent spend
(`wiki/Research/Audit-Reports-2026-12-15/agent-token-efficiency.md`). Each spawn relearns the same repo
rules. Agent files in `.claude/agents/` are static, Claude-only primers. `.wardens/ledger.jsonl` records
every deny but is gitignored, per machine and never fed back.

## Mechanism

- **Store.** Plain committed files, one directory per warden:
  `.claude/wardens/memory/<warden>/MEMORY.md` (plus optional topic notes in the same directory).
  Hard cap 100 lines and 8 KB per `MEMORY.md`, enforced by the `warden-memory` gate in `bun run repo check`.
- **Read.** `bun run warden memory load <warden>` prints the capped memory. The MissionBrief standing
  constraints tell every warden to run it first. The brief is the one carrier every harness (Claude Code,
  Antigravity, Codex, Cursor) reads, so any harness that runs the warden protocol gets the same memory.
  The `.claude/agents/*.md` primer lines are Claude-side sugar only.
- **Write.** A warden may add `memory-proposals:` (a list of short strings) to its UpwardReport.
  `bun run warden check-report` and `bun run repo warden-report` validate format, size and secret
  patterns. `bun run warden memory promote <warden> <report>` merges accepted proposals into the file;
  the change lands only through PR review. No warden edits its own memory.
- **Seed.** Curated from the pilot wardens' real denies in the main checkout's `.wardens/ledger.jsonl`
  (2026-11-17 to 2026-12-16) and dispatch rejections. Not dumped.

Pilot wardens: `tooling-warden`, `kernel-warden`, `harness-warden`.

## Decision rule (fixed before any pilot mission ran)

Unit: one warden mission = one subagent transcript whose `agentType` is a pilot warden.

- **Primary metric:** billed tokens per mission (input + cache-create + output; cache-read reported
  separately), median per warden, pilot vs baseline. Baseline = every pilot-warden mission from
  2026-11-17 to 2026-12-15, read with `bun run repo session-stats --all-dirs --agent-type <warden>`.
- **Secondary:** hook denies per mission, repeated reads (same file read 2+ times in one mission),
  failed first attempts (first report not `completed`), UpwardReport validity rate.
- **Lift claim** requires all of: at least 10 pilot missions across the three wardens; median billed
  tokens per mission down at least 15% against baseline; denies per mission not up; report validity not
  down. Missions vary widely in size, so the baseline interquartile range is reported next to every
  median and a difference inside it is called noise.
- **Under 10 pilot missions:** verdict is "underpowered, no claim". The pilot keeps running until
  `expires`, then this rule is applied again.
- **Revert** (delete the store, the standing constraint and the primer lines) if, at `expires`, there is
  no lift, or denies per mission or report invalidity went up.

## Known limits

- Many denies are read-only commands missing from a warden's `run` allowlist (`sed -n`, `/usr/bin/grep`).
  Memory changes habits; it does not fix authority sizing. Allowlist sizing stays a separate decision.
- Denies on `.claude/worktrees/agent-*/…` paths come from worktree-isolated dispatches whose paths do not
  match the authority globs. That is a tooling defect, not a lesson, and is not seeded into memory.

## Results

### Baseline (2026-11-17 to 2026-12-16, before memory existed)

`bun run repo session-stats --all-dirs --agent-type <warden> --since 2026-11-17 --until 2026-12-16`:

| Warden | n | Billed tokens/mission, median (p25..p75) | Cache-read/mission, median | Hook denies total | Repeated reads total | Ledger coverage |
|---|---|---|---|---|---|---|
| tooling-warden | 56 | 82,776 (38,508..120,201) | 935,349 | 14 | 13 | 3/56 missions |
| kernel-warden | 190 | 124,319 (72,866..209,966) | 2,608,729 | 103 | 124 | 10/190 missions |
| harness-warden | 125 | 146,572 (79,320..278,919) | 3,904,348 | 59 | 51 | 10/125 missions |

Report validity is unmeasurable for the baseline: every stop-hook `report` record for these wardens is
`valid:false` with `status:null` (no block found), and the `valid:true` records come from the
`check-report` CLI, which records no agent id to join on. Warden denies join to only 23 of 371 baseline
missions (the ledger has agent ids for these wardens only from 2026-11-30).

### Pilot missions at merge (2026-12-16)

| Mission | Warden | Billed tokens | Hook denies | Repeated reads | Report |
|---|---|---|---|---|---|
| warden-memory-store-cli (built the CLI; memory did not exist yet, so not a pilot mission) | tooling-warden | 236,069 | 0 | 1 | valid, completed 0.85 |
| session-stats-per-warden (memory loaded) | tooling-warden | 181,825 | 2 | 0 | valid, completed 0.8 |
| memory-read-path-probe (memory loaded, read-only) | kernel-warden | 39,003 | 0 | 1 | invalid: confidence 0.9 without `verification` |

Verdict: **underpowered, no claim** (n = 2 missions with memory loaded, rule needs 10). The missions are not comparable to the baseline
in size: two were multi-file TDD builds, one a 7-tool-call read-only probe. Warden denies for pilot
missions are **unmeasured**: the wardens plugin hooks did not write to the ledger from this Orca session,
so only CLI records exist. The session-stats-per-warden warden loaded memory and still ran commands its
memory says are denied (`sed -n`, `/usr/bin/grep`, `for` loops; self-reported). One data point, but it is
the opposite of the hoped-for effect.

Read path: verified in one real Claude Code dispatch (the probe quoted the seeded `.changeset` lesson
verbatim from `bun run warden memory load kernel-warden`). Antigravity: **unverified** (quota exhausted
until 2026-12-18 15:00Z). Dry check only: `scripts/warden.sh memory load` exits 0 and prints the memory
with an empty environment, no `node` on PATH and `WARDENS_CLI` pointing at a missing file, so it depends
on nothing Claude-specific.

### Next measurement

Re-run the commands above with `--since 2026-12-16` once at least 10 pilot missions exist, from a session
where the wardens plugin hooks record to the ledger. Apply the decision rule above unchanged.
