---
name: repo-tool
description: Use at the start of any repo work and whenever a hook denies a command. The `bun run repo` dev CLI replaces ad-hoc grep, piped tests and script hunting; this is its decision flow, override syntax and how to extend its manifests.
---

# repo-tool

`bun run repo help --all` lists every command and catalogued script. Policy lives in `tools/repo/*.json`; read `tools/repo/README.md` only to change it.

## Flow

1. `bun run repo status` - branch, active plans, debt, authority-doc pointers. Before editing the main checkout, `bun run repo lanes`: every worktree with its branch, ahead/behind `dev`, uncommitted files and orphan flags (stale-dirty: changes untouched 24 h; merged-clean: clean, fully in `dev`, idle 24 h; prunable). Another session may own the main checkout: work in your own worktree. Report only; `--json` adds each cleanup command.
2. `bun run repo scope <files>` - owner/warden, checks and docs the change touches (no files = your diff).
3. `bun run repo find "<q>" [--wiki|--code|--scripts]` - locate; then `bun run repo outline <file>` and Read a range.
4. `bun run repo place <path>` before creating a file (`place --kind plan` = where a kind goes).
5. Edit with Edit/Write. No `sed -i`, no scripted replace.
6. `bun run repo test <paths> [-t <name>]` - scoped tests; prints counts, failing names and each failure's error, expected/received and location; full log saved. Never pipe `bun test` (the hook rewrites a plain piped call to this command and denies the rest). A `N error` in the counts is an unhandled error outside any test (file load, between tests): the run fails and names it `unhandled error in <file>: <message>`. Full suite: `bun run repo test --all` (one run per `packages/<x>`, `apps/<x>`, `tools/<x>` and `scripts`, queued on the test slots, totals plus each failed chunk; Bash `timeout` 600000). Do not run `repo test packages` as one run: it exceeds the 600 s cap. Each run gets one temp root (`<tmp>/ra-tests-<pid>-*`, removed on exit) holding TMPDIR and HOME (a mirror of your home without `~/.reactive-agents`, so suites never write agent memory, runs or traces into the real one). The root test preload blocks real DNS: a lookup, `fetch` or `Bun.connect` of any host but localhost, `*.localhost` or an IP literal fails at once with `test tried real DNS for "<host>"` (inject a resolver or a fetch stub); `REPO_TEST_ALLOW_DNS=1` opts a live run out, `REPO_TEST_DNS_ALLOW=a,b` allows names, `REPO_TEST_DNS_TRACE=<file>` logs every blocked call (source `tools/repo/src/lib/dns-guard.ts`). `repo test`, `repo verify` and `repo ci` first run `bun run repo janitor` (reaps leaked test dirs of dead PIDs and a stale/oversized `node-compile-cache`; `--dry-run` to preview; it also lists, never deleting, each with its cleanup command: every linked git worktree idle > 24 h, test-fixture memory dirs in the real `~/.reactive-agents/memory`, `.turbo` > 2 GB, the bun install cache > 5 GB and big temp entries) and refuse to start when MemAvailable < 1 GB, swap > 97% full with MemAvailable < 3 GB, or a RAM-backed temp dir is > 80% full (`bash scripts/mem-watch.sh` shows top RSS). `repo test --all` and `repo ci` re-check before each chunk/step and start no more once the guard refuses. Before a build, probe or bench: `bun run repo guard && bun run build` (same checks, exit 1 on refuse). Opt in: `REPO_TEST_MEM_MAX=8G` runs tests in a memory-capped systemd scope; `REPO_TEST_TMPDIR=$HOME/.cache/ra-tmp` moves test temp to disk.
7. `bun run repo verify <pkg-dir>` - tests + typecheck + narrow gates for one package.
   In a linked worktree (`.claude/worktrees/<x>`), `repo test` and `repo verify` first run `bun run repo worktree-prep`: a `bun install --frozen-lockfile` the first time (~8 s) and a turbo build of every `packages/*` dist (44 s cold, 0.35 s cached). Without it the worktree resolves modules from the main checkout's `node_modules` (wrong hoisted versions, e.g. `OTLPTraceExporter is not assignable to SpanExporter`) and its `dist`. The hook prefixes `worktree-prep` to a raw `turbo`/`tsc`/`bun test` call in a worktree not yet installed. It never touches the main checkout.
   **Prep off** (quiet host, "no builds" briefs): create an empty `.repo-logs/no-prep` in the worktree with the Write tool (gitignored; Write does not pass the Bash hook), or set `REPO_WORKTREE_PREP=off` (session env or a one-command prefix). Then nothing is installed or built by `repo test`, `repo verify`, `repo worktree-prep` or the hook. A worktree that is already prepared runs with one `worktree-prep: off` line (its `dist` is not rebuilt after your `packages/*` edits); an unprepared one makes `repo test`/`verify` exit 1 naming what is missing, and a raw `turbo`/`tsc`/`bun test` call runs as written with a hook note that it resolves from the main checkout. `repo find`, `outline`, `scope`, `status`, `place` and `check` never prep. To turn prep back on: delete the marker (and unset the variable), then `bun run repo worktree-prep`.
   A failed prep build prints the failing package, its first error lines and the log, and is recorded in `.repo-logs/worktree-prep-failed.json`: `repo test`/`verify` report it again without rebuilding until `packages/*`, `bun.lock` or HEAD changes; `bun run repo worktree-prep` always retries.
8. `bun run repo check --all` before commit/handoff (`--only <id>` for one gate). `docs-main-links` fails when a docs, README or public-skill link `github.com/<this repo>/(blob|tree)/main/<path>` names a path not on `origin/main` (offline, from the local ref; `git fetch origin main` refreshes it): use `blob/dev` until the release lands it. Workflow edits: `check-actionlint` lints `.github/workflows` (pinned actionlint, cached under `node_modules/.cache/actionlint`; skips with a warning offline, required in CI) and `workflow-invariants` fails when a deploy job can start from a ref its environment rejects or a concurrency group can cancel a deploy. Neither runs GitHub-side rules: a new or changed workflow trigger or deploy path is exercised with `workflow_dispatch` on a branch (`gh workflow run <file> --ref <branch>`) before anything relies on it. Release-path steps run on dev in `release-rehearsal.yml`.
9. `bun run repo ci` before push: runs `.github/workflows/ci.yml`'s own steps on a fresh `git clone --local` of HEAD (committed state only, no `.env`), with CI=true, no API keys, a temp HOME and TMPDIR, and Ollama unreachable. Prints one line per step, logs to `.repo-logs/ci-<time>/`, removes the clone. A full run takes many minutes: from an agent, run it as a background task, never with a foreground Bash call. A pass records the commit, so the `pre-push` hook does not re-run it. The hook also skips a commit whose changes since a recorded ancestor touch only `wiki/**`, `.agents/**` or root `*.md`, and says so; it runs `bun run repo check --all` instead, and a failing check blocks the push. A tag push always runs the mirror. `--only <job>` runs one ci.yml job. `--fast` runs install, build, typecheck, `check --all` and changed-package tests; it is weaker than CI. `--run '<cmd>'` runs only install plus `<cmd>` in the CI-like clone, to reproduce one CI-only failure. `--dry-run` prints the plan. If ci.yml gains a step the mirror cannot map, `repo ci` fails until `tools/repo/src/lib/ci-plan.ts` learns it.

Dispatching a warden: `bun run repo warden-report --brief <file|->` warns for each standing constraint the MissionBrief omits (list: `.agents/skills/mission-brief/SKILL.md`, Standing constraints); `bun run repo warden-report <file>` validates the UpwardReport that comes back.

## Which CLI

| CLI | Use for |
|---|---|
| `bun run repo` | Navigating, scoping, testing and gating this repo's source. |
| `bun run rax` | The product CLI (running agents, `rax ps`, `rax attach`). |
| `rax-diagnose` | Root cause of a recorded run: `rax-diagnose cause <runId\|path>`. |

## A hook denied me

Take the printed alternative; do not retry the same command. A genuine exception:
`REPO_ALLOW=<ruleId> REPO_ALLOW_REASON="<why>" <command>` (logged to `.repo-logs/overrides.jsonl`).
A hook is in your way (broken or wrong): prefix one Bash command with `REPO_HOOKS=off`; for Write use `repo place --allow`; `REPO_HOOKS=off` in the launching shell disables all (logged). Then report the rule.
Blocked new file: move it to the printed canonical location, or `bun run repo place --allow <path> --reason "<why>"` (60 min, logged).

## Extend the tool (one manifest each, each has a `*-valid`/coverage check)

- Hook rule: `tools/repo/rules.json` (>=2 deny + >=2 allow examples). `check --only rules-valid`.
- Check: `tools/repo/checks.json` (`builtin:<name>` in `src/lib/builtins.ts` or `scripts/check-*.sh`). A new gate that finds existing violations lists them in an expiring known list in its lib (e.g. `KNOWN_UNSHIPPED` in `shipped-assets.ts`): warned until `until`, failing after, and a fixed entry left in the list fails as stale.
- Ownership row: `tools/repo/ownership.json`, one per `packages/*` / `apps/*` dir. `check --only ownership-coverage`.
- Script catalog entry: `tools/repo/catalog.json`. `check --only catalog-coverage`.
- Placement rule: `tools/repo/placement.json` (>=2 ok + >=2 bad examples). `check --only placement`.
- Skill or warden text: `tools/repo/skills.json` (index gaps, shared warden paragraph). `check --only skills-valid`.
