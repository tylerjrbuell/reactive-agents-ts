import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

/**
 * Where a new workspace package must be registered besides its own directory, checked fast so a new package
 * fails `repo check` (pre-commit and `--all`) instead of the full test suite at push time (2026-11-30: docs-mcp
 * and mcp-server passed every gate, then failed the pre-push mirror on these registries).
 *
 * - AGENTS.md "### Package Dependency Tree" block, both directions. Same parse as
 *   packages/core/tests/doc-drift.test.ts, which stays the full-suite pin.
 * - apps/docs framework facts (`derive-framework-facts.ts --check`): framework-facts.json is current and docs agree
 *   with code, including a stability.json tier for every public package.
 */

const TREE_HEADING = "### Package Dependency Tree"
/** Facts check, run as its own script so this module does not import app code. */
export const FACTS_SCRIPT = "apps/docs/scripts/derive-framework-facts.ts"

/** `name` of every `packages/<dir>/package.json` that has one, sorted. */
export function diskPackageNames(root: string): string[] {
  const dir = join(root, "packages")
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry, "package.json")
    if (!existsSync(p) || !statSync(p).isFile()) continue
    const name = (JSON.parse(readFileSync(p, "utf8")) as { name?: unknown }).name
    if (typeof name === "string" && name.length > 0) out.push(name)
  }
  return out.sort()
}

/** Body of the first fenced block after the tree heading; throws when the anchor or fence is gone. */
export function treeBlock(agentsMd: string): string {
  const at = agentsMd.indexOf(TREE_HEADING)
  if (at === -1) throw new Error(`AGENTS.md has no "${TREE_HEADING}" heading`)
  const after = agentsMd.slice(at)
  const open = after.indexOf("```")
  if (open === -1) throw new Error(`no code fence after "${TREE_HEADING}" in AGENTS.md`)
  const start = open + after.slice(open).indexOf("\n") + 1
  const close = after.indexOf("```", start)
  if (close === -1) throw new Error(`unterminated dependency-tree fence in AGENTS.md`)
  return after.slice(start, close)
}

/** Package names the tree block names: `@reactive-agents/<x>` literals and the `a, b <- deps` / `no deps: a, b` left-hand sides. */
export function treeNames(block: string): Set<string> {
  const refs = new Set<string>()
  for (const m of block.matchAll(/@reactive-agents\/[a-z0-9-]+/g)) refs.add(m[0])
  if (/(?<![@/\-a-z])reactive-agents(?![/\-a-z0-9])/.test(block)) refs.add("reactive-agents")
  if (/\bcreate-reactive-agent\b/.test(block)) refs.add("create-reactive-agent")
  for (const raw of block.split("\n")) {
    const line = raw.replace(/\([^)]*\)/g, "").trim()
    const names = line.startsWith("no deps:")
      ? line.slice("no deps:".length)
      : line.includes("<-")
        ? line.slice(0, line.indexOf("<-"))
        : ""
    for (const tok of names.split(/[\s,]+/)) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(tok)) continue
      refs.add(tok === "reactive-agents" || tok === "create-reactive-agent" ? tok : `@reactive-agents/${tok}`)
    }
  }
  return refs
}

/** AGENTS.md tree drift: on-disk packages the tree lacks, and tree names with no package on disk. */
export function agentsTreeDrift(root: string): { missing: string[]; dangling: string[] } {
  const disk = diskPackageNames(root)
  const named = treeNames(treeBlock(readFileSync(join(root, "AGENTS.md"), "utf8")))
  const diskSet = new Set(disk)
  return { missing: disk.filter((n) => !named.has(n)), dangling: [...named].filter((n) => !diskSet.has(n)).sort() }
}

/** Run the docs facts check; `lines` is its stderr+stdout, trimmed. Fails closed when the script is gone. */
export function factsCheck(root: string): { ok: boolean; lines: string[] } {
  if (!existsSync(join(root, FACTS_SCRIPT))) return { ok: false, lines: [`${FACTS_SCRIPT} not found; the facts check cannot run`] }
  const r = spawnSync(process.execPath, [FACTS_SCRIPT, "--check"], { cwd: root, encoding: "utf8", timeout: 30_000 })
  const lines = `${r.stderr ?? ""}\n${r.stdout ?? ""}`.split("\n").map((l) => l.trim()).filter((l) => l.length > 0)
  if (r.error) lines.unshift(`${FACTS_SCRIPT} did not run: ${r.error.message}`)
  return { ok: r.status === 0 && !r.error, lines }
}

/** The fix for the facts findings, in order: add a stability tier, fix other drift, then regenerate the facts file. */
export function factsNext(lines: readonly string[]): string {
  const steps: string[] = []
  const tier = lines.map((l) => l.match(/"([a-z0-9-]+)" has no tier/)?.[1]).find((d) => d !== undefined)
  if (tier !== undefined) steps.push(`add "${tier}": "<experimental|unstable|stable>" to packages in apps/docs/src/data/stability.json (match its README Stability line)`)
  else if (lines.some((l) => l.startsWith("drift:"))) steps.push("fix the drift named above")
  if (lines.some((l) => l.includes("framework-facts.json is stale"))) steps.push("bun run --cwd apps/docs facts")
  steps.push("bun run --cwd apps/docs facts:check")
  return steps.join("; then ")
}
