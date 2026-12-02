// Run: bun test packages/benchmarks/tests/run-import-side-effects.test.ts --timeout 15000
//
// Importing the bench CLI module (src/run.ts) must have no side effects. Tests
// import it for `parseArgs`. Before 2026-12-02 an import did two things at top
// level:
//   - `loadWorkspaceEnv()` copied the repo-root .env (API keys, OLLAMA_ENDPOINT)
//     into process.env, so every later test file in the same bun process saw the
//     developer's keys and live endpoints. That hid a CI-only failure
//     (seeded-runs-wire passed locally, failed in CI with no .env).
//   - `main()` ran the CLI with the test runner's argv, so a test import started
//     real benchmark runs against live providers.
// Both now run only when run.ts is the program entry (`import.meta.main`).
//
// The import happens in a child bun process: a clean env (no inherited keys, so
// a .env load would show), `--no-env-file`, argv naming an unknown session and a
// recording `process.exit`, so an import-time `main()` shows on every host,
// with or without a .env file.
import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { join } from "node:path"

const RUN_TS = join(import.meta.dir, "..", "src", "run.ts")
const REPO_ROOT = join(import.meta.dir, "..", "..", "..")

const PROBE = `
const exits = []
process.exit = (code) => { exits.push(code ?? 0) }
process.argv = [process.argv[0], ${JSON.stringify(RUN_TS)}, "--session", "__import_probe_unknown__"]
const beforeKeys = new Set(Object.keys(process.env))
const before = JSON.stringify(Object.entries(process.env).sort())
const mod = await import(${JSON.stringify(RUN_TS)})
await new Promise((r) => setTimeout(r, 100))
const after = JSON.stringify(Object.entries(process.env).sort())
const added = Object.keys(process.env).filter((k) => !beforeKeys.has(k)).sort()
console.log("PROBE " + JSON.stringify({ envChanged: before !== after, added, exits, hasParseArgs: typeof mod.parseArgs === "function" }))
`

describe("importing src/run.ts", () => {
  it("does not load the .env into process.env and does not run the CLI", () => {
    const res = spawnSync(process.execPath, ["--no-env-file", "-e", PROBE], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "/tmp" },
      encoding: "utf8",
      timeout: 60_000,
    })
    const line = res.stdout.split("\n").find((l) => l.startsWith("PROBE "))
    expect(line, `probe produced no result; stderr:\n${res.stderr}`).toBeDefined()
    const probe = JSON.parse(line!.slice("PROBE ".length)) as {
      envChanged: boolean; added: string[]; exits: number[]; hasParseArgs: boolean
    }
    expect(probe.hasParseArgs).toBe(true)
    // Key names only (never values) in the failure message.
    expect(probe.added).toEqual([])
    expect(probe.envChanged).toBe(false)
    // An import-time main() reaches "Unknown session" and calls process.exit(1).
    expect(probe.exits).toEqual([])
  }, 90_000)
})
