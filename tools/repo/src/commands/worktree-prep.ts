import type { Command } from "../cli.ts"
import { flagValue, rejectUnknown, splitArgs } from "../lib/args.ts"
import { resolveRoot } from "../lib/root.ts"
import { isLinkedWorktree } from "../lib/worktree.ts"
import { prepForRun } from "./test.ts"

/** `repo worktree-prep`: make a linked worktree verify on its own (install from the lockfile, build every package). */
export const worktreePrepCommand: Command = {
  name: "worktree-prep",
  summary: "Linked worktree: own lockfile install, then build packages/* dist",
  example: "bun run repo worktree-prep",
  detail: [
    "install: `bun install --frozen-lockfile` when node_modules is missing or older than bun.lock (~5-8 s)",
    "build: turbo build of packages/* (44 s cold, 0.35 s cached)",
    "why: without its own node_modules a worktree resolves modules from the MAIN checkout (wrong hoisted versions, its dist)",
    "no-op in the main checkout; `repo test` and `repo verify` run it automatically in a worktree",
  ],
  async run(args, io) {
    const { positionals, flagTokens } = splitArgs(args, ["--root"])
    const bad = rejectUnknown(io, "worktree-prep", flagTokens, { values: ["--root"] })
    if (bad !== undefined) return bad
    if (positionals.length > 0) return io.usage("worktree-prep takes no paths (it builds every package)", "bun run repo worktree-prep")
    const root = resolveRoot(flagValue(args, "--root"))
    if (!isLinkedWorktree(root)) {
      io.data({ worktree: false })
      io.result("skip: not a linked worktree (the main checkout manages its own install)")
      return 0
    }
    const failed = await prepForRun(root, io)
    if (failed !== undefined) return failed
    io.data({ worktree: true })
    io.result("worktree ready: own node_modules from bun.lock, packages/* dist built")
    return 0
  },
}
