---
name: mission-brief
description: Compose the MissionBrief YAML block that must open every dispatch to a warden (any subagent declared in `.claude/wardens.yaml`). Use BEFORE calling the Agent tool on a warden, and when re-dispatching after a failed UpwardReport. The wardens dispatch hook rejects briefs that are missing fields, vague, over the retry budget, or that widen the warden's authority.
---

# MissionBrief — intent in

> **Vendored** from [tylerjrbuell/wardens](https://github.com/tylerjrbuell/wardens) `skills/mission-brief/SKILL.md` (contract v2) so non-Claude agents see the same contract. With the `wardens` plugin enabled (`.claude/settings.json`), its hooks check briefs at dispatch. Edit upstream first, then re-sync. History: [[2026-09-03-warden-pilot-ratified]].

Commander's intent for one bounded mission: what done looks like, why it matters, and the box the warden works inside. The brief is the only context the warden gets, so it carries the *why* as well as the *what*.

## In this repo

- Fill the owner, `authority-bounds.paths` and the gates from `bun run repo scope <files>`. Ownership comes from `tools/repo/ownership.json`.
- List `bun run repo test <paths>` / `bun run repo verify <pkg-dir>` as the verification commands.
- Name code by symbol and file, not line number. Lines move within hours on an active branch.
- Word the brief in the terms of `wiki/Architecture/Design-Specs/2026-12-01-reactive-agents-ontology.md` (harness, kernel, kernel capability, lifecycle phase, run > pass > iteration, exit gate); gloss any internal label the first time.
- Domain wardens finish their own chores; don't list them as parent follow-ups: a `.changeset/<slug>.md` for user-visible behavior, and lowering their own file's ceiling in `scripts/check-file-size.sh` after a shrink. The docs metrics sync is not a warden chore (see Standing constraints).
- Paste the standing constraints below into every brief. Check a brief with `bun run repo warden-report --brief <file|->`; it warns for each one missing.
- **Parallel missions.** Wardens share one working tree. Two wardens in the same package at once see each other's half-done edits in their suite runs. Default: run same-package missions one after another. To run them in parallel, dispatch each with `isolation: "worktree"`, keep every brief path repo-relative (an absolute main-checkout path edits the main tree from inside a worktree), and apply each worktree's diff yourself. Different packages can share the tree; tell each warden the other is running.
  A fresh worktree installs and builds every package (~1 min of CPU) on its first `repo test`, `repo verify` or raw build/test command. When the host must stay quiet, add this constraint: "First action, before any Bash call: create an empty `.repo-logs/no-prep` with the Write tool. It switches off the worktree install and build; do not delete it or run a build." With it, `repo test` and `repo verify` exit 1 in an unprepared worktree, so the brief's success criteria must not require them (the parent runs the verifier later).

## Standing constraints

Every brief in this repo carries these under `constraints:`. Drop a line only when the brief says why (e.g. a mission that is allowed live model calls).

```yaml
  constraints:
    - "No commits, pushes or tags; the parent integrates."
    - "Edit files with the Edit tool (Write for new files); no sed -i or scripted edits."
    - "Never git stash."
    - "Do not run `bun run --cwd apps/docs metrics` or `metrics:sync-readme` (owner approval pending)."
    - "From a worktree, never rebuild or touch the main checkout's dist or node_modules."
    - "No live model calls unless this brief allows them."
    - "State the decision rule before measuring."
    - "First action: run `bun run warden memory load <your warden name>` and apply what it prints."
```

The last line is the warden memory read path (pilot: `wiki/Research/Pilots/2026-12-16-warden-memory-pilot/README.md`). It lives in the brief, not in a primer, because the brief is the one thing every harness hands the warden. A warden with no memory yet gets a one-line note.

## Format

Put this block at the very top of the Agent `prompt` (a fenced ```yaml block is fine). Values are plain strings or `-` lists of strings.

```yaml
mission-brief:
  task: <short-slug>                      # ledger key; used by `warden stats`
  end-state: <one sentence, observable>    # what is true when the mission is done
  why: <one sentence>                      # the constraint or motivation; lets the warden make judgment calls
  key-tasks:                               # ≤ 5, ordered; more than 5 = split the mission
    - <step>
  authority-bounds:
    paths:                                 # edit scope for THIS mission; must sit inside the warden's authority
      - <glob>
    commands:                              # the verification commands you expect it to run
      - <command>
    out-of-scope:                          # explicit refusals: say what NOT to touch
      - <thing>
  constraints:                             # this repo: the Standing constraints block above, verbatim
    - <constraint>
  success-criteria:                        # deterministic gates you will re-run yourself
    - <command → expected result | file:line landmark | LOC ceiling>
  attempt: 1                               # increment on every re-dispatch of the same mission
  retries-allowed: 2
  prior-blockers:                          # on attempt > 1: the blockers from the last UpwardReport, verbatim
    - <blocker>
  approved-actions:                        # actions the user approved after a needs-approval report
    - <action>
```

## Rules the hook enforces (dispatch is denied in `enforce` mode, recorded in `warn` mode)

1. `end-state`, `why`, `success-criteria`, `authority-bounds.paths` are present and are not `TBD`/`TODO`/`???`.
2. Every `authority-bounds.paths` glob sits inside the warden's authority. **A brief can narrow authority, never widen it.** If the work needs paths the warden doesn't own, run `bun run repo scope <path>` and dispatch the owner, or split the mission.
3. `key-tasks` has ≤ 5 items.
4. `attempt ≤ 1 + retries-allowed`. When the budget is spent you escalate to the user. You don't re-dispatch.

## Writing a good brief

- **End-state is observable.** "`loop-detector.ts` resets the streak only on ACTION steps; `bun run repo test …/reflect/` green." It is not "improve the loop detector."
- **Why is the real reason**, including the incident or constraint, so the warden can reject a plausible-but-wrong approach.
- **Success criteria are things you can re-run.** If you can't verify it deterministically, it isn't a criterion.
- **Out-of-scope names the tempting adjacent fix.** That's where wardens drift.
- On a retry, change something. Copy `prior-blockers` and adjust `key-tasks`. An identical re-dispatch is a silent retry.

## Example

```yaml
mission-brief:
  task: loop-detector-streak-reset
  end-state: "loop-detector.ts streak counter resets only on ACTION steps; reflect tests green."
  why: "IC-1 (Apr 12) regression — observations were resetting the streak, masking infinite loops."
  key-tasks:
    - Locate streak-reset call sites in loop-detector.ts
    - Write a failing test asserting the streak persists across an observation
    - Implement the guard
    - Run the reflect tests, then verify the reasoning package
  authority-bounds:
    paths:
      - packages/reasoning/src/kernel/capabilities/reflect/**
    commands:
      - bun run repo test packages/reasoning/src/kernel/capabilities/reflect/
      - bun run repo verify packages/reasoning
    out-of-scope:
      - Changes to act.ts or terminate.ts
  success-criteria:
    - "New test fails before the change and passes after"
    - "bun run repo verify packages/reasoning → green"
  attempt: 1
  retries-allowed: 2
```
