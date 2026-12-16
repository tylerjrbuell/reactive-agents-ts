# tools/repo

Internal dev CLI: `bun run repo help`. All policy lives in JSON manifests next to this file; the TypeScript is generic.
Every manifest has `schemaVersion: 1`. Rows in `checks.json`, `rules.json`, `placement.json` (rules and `grandfathered`) carry `owner`/`reviewBy`: warn when past, `check --all` (CI) fails 30 days later; hooks and pre-commit only warn. `ownership`, `catalog`, `baseline` rows have no `reviewBy`.
`bun tools/repo/src/cli.ts <cmd>` skips bun's `$ …` echo and exit-code wrapper line that `bun run repo` adds. Exit codes: 0 ok, 1 check failed, 2 usage, 3 internal error (pre-commit fails open on 3).

## Orient and route
`bun run repo status` prints branch, active plans, open debt, and pointers to the authority doc's headings (never its text).
`bun run repo warden-report <file|-> [--retries N]` validates a warden's `upward-report:` block and prints `next:` per the Dispatcher FSM.
`bun run repo find "<query>" [--wiki|--code|--scripts]` is ranked, capped search over git's file universe (use it, not shell `grep -r`).
`bun run repo outline <file.md|.ts>` lists headings/exports with line numbers so you Read a range, not the whole file.
`bun run repo session-stats [--since <ISO>]` measures Claude transcripts against `baseline.json`; with `--since` and >=3 sessions it exits 1 if a habit threshold is missed. `--all-dirs` scans every `~/.claude/projects` dir naming the main checkout (linked and Orca worktrees included); `--json` adds a `tokens` block (input, cacheRead, cacheCreate, output, modelCalls; main vs subagent; one count per assistant message id). Under `--all-dirs`, `warns` and `overrides` still come from this checkout's `.repo-logs` only (labelled; `logsCoverSessions: false` in `--json`), so the overrides threshold is skipped.

`bun run repo session-stats --all-dirs --agent-type <warden> [--since <ISO>] [--until <ISO>] [--ledger <path>] [--json]` reports per-mission numbers for one subagent type instead (no thresholds, exit 0). A mission is one `<session>/subagents/agent-<id>.jsonl` whose `agent-<id>.meta.json` has that `agentType`, windowed by its first timestamp (`--since` inclusive, `--until` exclusive). It prints n and, per mission, the median with p25..p75 (linear interpolation) of billed tokens (input + cacheCreate + output), cache-read tokens, warden denies, hook denies and repeated reads (a Read of a `file_path` already read in the mission), plus the UpwardReport valid and completed rates. Warden denies and the report outcome come from the wardens ledger joined on `agent_id = <id>` (last report wins; no record = `unknown`, not invalid). The ledger resolves like the wardens CLI: `--ledger`, `WARDEN_LEDGER_PATH`, `WARDEN_LEDGER_DIR/ledger.jsonl`, the main checkout's `.wardens/ledger.jsonl` from a linked worktree, then `<root>/.wardens/ledger.jsonl`. `--json` adds the per-mission rows. The warden memory pilot (`wiki/Research/Pilots/2026-12-16-warden-memory-pilot/README.md`) reads its baseline and verdict from this.

## Add a hook rule (`rules.json`)
1. Append to `rules`: `id`, `match.command` (regex), `match.notInside` (`quotes`, `heredoc-to-file`), `reason`,
   `alternative` (`{name}` fills from a named regex group), `owner`, `reviewBy`.
2. Give it at least 2 `examples.deny` and 2 `examples.allow`. `rules-valid` checks each deny is denied by this rule
   and each allow is allowed by every rule.
3. `bun run repo check --only rules-valid`. A malformed file fails the check but the hook fails open (see
   `.repo-logs/hook-errors.jsonl`).
Override one call: `REPO_ALLOW=<id> REPO_ALLOW_REASON="<why>" <command>`; logged to `.repo-logs/overrides.jsonl`.

Escape hatch: prefix one Bash command with `REPO_HOOKS=off`; for Write use `repo place --allow`; `REPO_HOOKS=off` in the launching shell (before Claude Code starts) disables all. Logged to `.repo-logs/overrides.jsonl`.
Shipped as `warn`: placement rules `no-stray-artifacts`, `root-allowlist`, `scripts-only`, `tests-beside-code`. Warn text drops the override hint (the call already proceeded). When several placement rules match a path, a `deny` beats an earlier `warn`.
Rules and placement rules take `"mode": "deny"` (default) or `"warn"` (allow + same text as advice); other values fail load. Promote warn to deny by editing the manifest once `session-stats` shows no false positives. Placement `warn` applies to the hook only: the CI `placement` check fails either way.
Every deny/warn is appended to `.repo-logs/denies.jsonl`; `session-stats` reports `hookDenies`, `repeatedDenies` (rule denied >=3x in one session) and `warns`, and `status` lists removal candidates (0 denies in 30d, log >=7 days old) and rules overridden >=3x.
Message budget (`rules-valid`, `placement`): rendered text <=4 lines and <=400 chars; hook rule `alternative` must name a backticked command or tool. Placement `nextHint` (optional, `{base}` = basename) feeds the single `next:` line of `repo place`.
Latency budgets are tests (`tests/friction.test.ts`): hooks <300 ms; scope/place/find <1.5 s; set `REPO_BUDGET_FACTOR=3` on slow CI to scale them.

## Add a check (`checks.json`)
`check --staged` selects by `git diff --cached` (what pre-commit uses); `--changed` is the working diff plus untracked. `as-unknown-as-*` entries have `stages: []`: they are enforced by `packages/runtime/test/as-unknown-as-ceiling.test.ts`, and `repo ratchet` measures them.
Add an entry (`id`, `script`, `scope`, `stages`, `owner`, `reviewBy`). `script` is `scripts/check-*.sh` or
`builtin:<name>` (implement in `src/lib/builtins.ts`). Every `scripts/check-*.sh` needs exactly one entry.

## Warden coverage (`warden-coverage`, PR body evidence)
`.wardens/` is gitignored and per machine, so CI cannot see which wardens ran. The `warden-coverage` check (stage `ci`) reads the PR body instead: every changed file a warden owns (`ownership.json`, non-null `owner`) needs a row in the `## Warden coverage` table naming one of its owners. Files with no ownership row, or only `owner: null` rows, never fail; a change that owns nothing needs no table.

```
## Warden coverage
| path | warden | report |
|---|---|---|
| tools/repo/src/lib/ | tooling-warden | completed (wg-123) |

### Unwarded edits
none
```

- `path` is a file, a directory (`dir/` or `dir`) or a glob (`dir/**`); backticks are fine. `warden` must be one of the file's owners (`bun run repo scope <file>`): a row naming another warden does not cover it. `report` is the UpwardReport status or id; `tbd`, `todo`, `-`, `?`, `n/a` and `<...>` are placeholders and fail. Exactly 3 non-empty cells per row, header and `|---|---|---|` separator first.
- `Unwarded edits` lists owned files edited without their warden (`- path (reason)`, as a `###` heading or a `**Unwarded edits:**` line); `none`, `-` or empty means none. An owned file listed there fails the check even if a row covers it: the warden did not run, so dispatch it and drop the line.
- HTML comments are stripped before parsing, so the template's example row is not evidence. Heading level and case are free.
- Env: `PR_BASE_SHA` (unset = skip, ok), `PR_HEAD_SHA` (default `HEAD`), `PR_BODY` (unset = empty). Changed files are `git diff --name-only --no-renames $PR_BASE_SHA...$PR_HEAD_SHA`, so deletions and both sides of a rename count.
- CI: `.github/workflows/warden-coverage.yml` runs it on `opened`, `synchronize`, `reopened` and `edited` PRs to `main`/`dev` (`edited`, so fixing the body re-runs it). No bot exemption: no workflow or config opens bot PRs today (no dependabot, renovate or release-PR action); add one when that changes.
- Local run (reproduce a CI failure, or check a body before pushing):
  ```bash
  PR_BASE_SHA=$(git merge-base origin/dev HEAD) PR_HEAD_SHA=HEAD \
    PR_BODY="$(gh pr view --json body -q .body)" bun run repo check --only warden-coverage
  ```
- The wardens plugin ledger (`.wardens/`, `warn` mode in `.claude/wardens.yaml`) is unchanged; this check is the deterministic floor under it, not a replacement.

## Warden memory (`warden-memory`, provider-agnostic)
Pilot: `wiki/Research/Pilots/2026-12-16-warden-memory-pilot/README.md`. Each warden's lessons are plain committed files, `.claude/wardens/memory/<warden>/MEMORY.md` plus optional topic `*.md` in the same dir, so any harness reads the same memory (never Claude Code `memory:` frontmatter). Caps (constants in `src/lib/warden-memory.ts`, not `wardens.yaml` keys, which `warden doctor --strict` rejects): 100 lines and 8192 bytes per `MEMORY.md`; a proposal list holds at most 3 single-line strings of at most 240 chars.
- `bun run warden memory load <warden>` (= `bun run repo warden-memory load <warden>`): prints the capped memory (truncation marked) and topic note names. Undeclared warden (not a key under `wardens:` in `.claude/wardens.yaml`) exits 1; no memory yet prints a one-line note, exit 0. `scripts/warden.sh` routes `memory` before resolving the pinned CLI, so it works offline, with a cold cache and in CI. Every MissionBrief carries the standing constraint `memory-load` (`src/lib/brief-constraints.ts`).
- A warden proposes lessons under `memory-proposals:` in its UpwardReport. `bun run repo warden-report` and `bun run warden check-report` validate them (list, count, single line, length, the `.githooks/pre-commit` `secret_patterns` regex, pinned equal by a test); `check-report` runs the pinned CLI, then `warden-memory validate` on the same text (stdin `-` is buffered), and fails if either fails.
- `bun run warden memory promote <warden> <report-file|-> [--only 1,3]`: the parent appends accepted proposals as `- <text>` under `## Lessons`, skips exact duplicates, and refuses (writes nothing) past the cap. The change lands through PR review; no warden edits its own memory.
- Gate `warden-memory` (pre-commit + ci; `bun run repo warden-memory check` runs the same logic): fails on a store dir that names no declared warden, an over-cap `MEMORY.md`, a symlink, or a secret match in any store file.

## Add an ownership row (`ownership.json`)
One row per `packages/*` and `apps/*` directory; `ownership-coverage` names the missing one in its `next:` line.

## Add a catalog entry (`catalog.json`)
Every script in catalog scope needs `id`, `path`, `kind`, `summary`, `invoke`. `catalog-coverage` names the gap.

## Before creating a file
`bun run repo place <path>...` says `ok` or the broken rule plus the canonical location; `bun run repo place --kind plan` answers "where do plans go?" (kinds: plan spec decision debrief audit experiment failure-mode test script skill).
The `Write` hook (`hook pre-write`) denies a NEW file that breaks a rule in `placement.json`; existing files, out-of-repo paths and `hookExempt` scratch dirs (`.superpowers/` etc.) pass. Override: `bun run repo place --allow <path> --reason "<why>"` (env vars cannot reach a Write call).
Add a rule: append to `placement.json` `rules` (`scope`/`exempt`/`allow`/`deny` globs, `naming` basename regex, `canonical`, >=2 `ok` + >=2 `bad` examples); every matching rule applies, and a `deny` beats a `warn`.
`grandfathered` lists known violations (`path`, `reason`, `reviewBy`); it may only shrink. The `placement` check fails on a new violation or a stale entry, with `next:`.
`scripts/` holds runnable scripts only (rule `scripts-only`): tests, data and docs live beside their owner.
