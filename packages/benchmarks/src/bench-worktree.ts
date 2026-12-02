// File: src/bench-worktree.ts — run live benches from a pinned worktree, not the main checkout.
//
//   bun run packages/benchmarks/src/bench-worktree.ts --sha <sha> [--no-build] [--rebuild]
//
// A bench run from the main checkout runs whatever is on disk while other
// sessions edit and commit there: on 2026-12-02 the adaptive A/B arms were
// stamped with two SHAs because `dev` moved mid-run. This creates (or reuses)
// `.claude/worktrees/bench-<shortsha>` detached at <sha>, installs and builds
// the bench's dependency packages there (`turbo --filter=@reactive-agents/benchmarks^...`),
// and prints the command prefix that runs H3, an adaptive arm or a gate from it.
// Run those from the main checkout's root so bun loads its `.env` (API keys);
// the code, the recorded SHA and the reasoning dist all come from the worktree.
//
// It refuses to reuse a worktree that sits at another SHA or has uncommitted
// edits in behavior packages: a pinned bench checkout is never edited.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { dirtyBehaviorPackages, git, headSha, mainCheckoutRoot } from "./bench-checkout.js"

/** Where the bench worktree for `fullSha` lives under the main checkout. Pure. */
export function benchWorktreePath(mainRoot: string, fullSha: string): string {
  return join(mainRoot, ".claude", "worktrees", `bench-${fullSha.slice(0, 9)}`)
}

/** Stamp written after a successful install + build; its content is the SHA it was built at. */
const readyStamp = (wt: string): string => join(wt, "node_modules", ".bench-worktree-ready")

/** Runs a command with inherited stdio; true on exit 0. Swapped in tests. */
export type CommandRunner = (cmd: string, args: readonly string[], cwd: string) => boolean

const runInherit: CommandRunner = (cmd, args, cwd) => spawnSync(cmd, [...args], { cwd, stdio: "inherit" }).status === 0

export interface BenchWorktreeResult {
  readonly path?: string
  readonly sha?: string
  readonly created?: boolean
  readonly built?: boolean
  readonly error?: string
}

/**
 * Create or reuse the bench worktree for `sha`, then install and build the
 * bench's dependencies there unless `build` is false or the ready stamp
 * already names this SHA (`rebuild` forces it).
 */
export function ensureBenchWorktree(opts: {
  readonly sha: string
  readonly mainRoot: string
  readonly build: boolean
  readonly rebuild?: boolean
  readonly run?: CommandRunner
}): BenchWorktreeResult {
  const run = opts.run ?? runInherit
  const full = git(opts.mainRoot, ["rev-parse", "--verify", "--quiet", `${opts.sha}^{commit}`])
  if (full === null || full === "") return { error: `bench-worktree: ${opts.sha} is not a commit in ${opts.mainRoot}` }
  const path = benchWorktreePath(opts.mainRoot, full)
  let created = false
  if (existsSync(path)) {
    const at = headSha(path)
    if (at !== full) {
      return { error: `bench-worktree: ${path} exists at ${at}, not ${full}. Remove it (git worktree remove ${path}) or use that SHA.` }
    }
    const dirty = dirtyBehaviorPackages(path)
    if (dirty.length > 0) {
      return { error: `bench-worktree: ${path} has uncommitted edits in ${dirty.join(", ")}; a pinned bench worktree is never edited. Remove it and re-create.` }
    }
  } else {
    if (git(opts.mainRoot, ["worktree", "add", "--detach", path, full]) === null) {
      return { error: `bench-worktree: git worktree add ${path} ${full} failed` }
    }
    created = true
  }
  const ready = existsSync(readyStamp(path)) && readFileSync(readyStamp(path), "utf8").trim() === full
  if (!opts.build || (ready && !opts.rebuild)) return { path, sha: full, created, built: false }
  if (!run("bun", ["install", "--frozen-lockfile"], path)) return { path, sha: full, created, error: `bench-worktree: bun install failed in ${path}` }
  if (!run("bunx", ["turbo", "run", "build", "--filter=@reactive-agents/benchmarks^..."], path)) {
    return { path, sha: full, created, error: `bench-worktree: building the bench's dependencies failed in ${path}` }
  }
  writeFileSync(readyStamp(path), `${full}\n`, "utf8")
  return { path, sha: full, created, built: true }
}

/** The commands that run benches from the worktree at `path`. Pure. */
export function formatBenchCommands(path: string, sha: string, mainRoot: string): string {
  const h3 = `${path}/packages/benchmarks/src/h3/run-h3.ts`
  return [
    `bench worktree: ${path}`,
    `  at ${sha}`,
    "",
    `Run from the main checkout root (cd ${mainRoot}) so bun loads its .env; the code that runs is the worktree's.`,
    "Give --out and --trace-root absolute paths under the main checkout so results land in its wiki.",
    "",
    "  prefix:   timeout 590 bun run " + h3,
    `  H3:       timeout 590 bun run ${h3} --out <abs results.json> --trace-root <abs dir> --tier qwen3:4b --k 5 --budget-sec 585`,
    `  arm:      RA_FINAL_TURN_THINKING=adaptive timeout 590 bun run ${h3} --out <abs arm.json> --trace-root <abs dir> --tier qwen3:4b --seed 8000 ...`,
    `  gate:     bun run ${path}/packages/benchmarks/src/gate/adaptive-cli.ts --baseline <off.json> --candidate <on.json> --mechanism <key>`,
    `  verdict:  bun run ${path}/packages/benchmarks/src/h3/verdict.ts --before <a.json> --after <b.json> --reason harness:<r>`,
    "",
    `Every cell records ${sha.slice(0, 9)} and provenance.checkout=worktree. Remove when done: git worktree remove ${path}`,
  ].join("\n")
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

if (import.meta.main) {
  const sha = arg("sha")
  const mainRoot = mainCheckoutRoot()
  if (!sha || !mainRoot) {
    console.error(mainRoot ? "usage: bun run packages/benchmarks/src/bench-worktree.ts --sha <sha> [--no-build] [--rebuild]" : "bench-worktree: not inside a git checkout")
    process.exit(2)
  }
  const r = ensureBenchWorktree({ sha, mainRoot, build: !process.argv.includes("--no-build"), rebuild: process.argv.includes("--rebuild") })
  if (r.error || !r.path || !r.sha) {
    console.error(r.error ?? "bench-worktree: failed")
    process.exit(1)
  }
  console.error(`bench-worktree: ${r.created ? "created" : "reused"} ${r.path}${r.built ? " (installed + built)" : " (no install/build this time)"}`)
  console.log(formatBenchCommands(r.path, r.sha, mainRoot))
  process.exit(0)
}
