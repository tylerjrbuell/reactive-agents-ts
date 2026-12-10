import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commands, main, type Streams } from "../src/cli.ts"

function capture(): { s: Streams; out: () => string; err: () => string } {
  let o = ""
  let e = ""
  return {
    s: { stdout: (t) => void (o += t), stderr: (t) => void (e += t) },
    out: () => o,
    err: () => e,
  }
}

describe("repo cli", () => {
  test("help lists non-hidden commands, not hook", async () => {
    const c = capture()
    expect(await main(["help"], c.s)).toBe(0)
    for (const cmd of commands.filter((x) => !x.hidden)) expect(c.out()).toContain(cmd.name)
    expect(c.out()).not.toContain("hook")
  })
  test("no args behaves like help", async () => {
    const a = capture()
    const b = capture()
    expect(await main([], a.s)).toBe(0)
    await main(["help"], b.s)
    expect(a.out()).toBe(b.out())
  })
  test("unknown command exits 2 with next line", async () => {
    const c = capture()
    expect(await main(["nope"], c.s)).toBe(2)
    expect(c.err()).toContain("unknown command: nope")
    expect(c.err().trimEnd().split("\n").at(-1)).toBe("next: bun run repo help")
  })
  test("every command has short summary and example", () => {
    for (const c of commands) {
      expect(c.summary.length).toBeLessThanOrEqual(80)
      expect(c.example.startsWith(`bun run repo ${c.name}`)).toBe(true)
    }
  })
  test("unknown flag exits 2", async () => {
    const c = capture()
    expect(await main(["help", "--bogus"], c.s)).toBe(2)
    expect(c.err()).toContain("next: ")
  })
  test("--json prints valid JSON rows", async () => {
    const c = capture()
    expect(await main(["help", "--json"], c.s)).toBe(0)
    const rows = (JSON.parse(c.out()) as { commands: { name: string; summary: string; example: string }[] }).commands
    expect(rows.map((r) => r.name)).toContain("help")
    expect(Object.keys(rows[0]!).sort()).toEqual(["example", "name", "summary"])
  })
})

describe("process stdout", () => {
  test("output past the 64 KB pipe buffer reaches a piped reader whole before exit", () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-drain-"))
    try {
      const script = join(dir, "big.ts")
      const lib = join(import.meta.dir, "..", "src", "lib", "output.ts")
      writeFileSync(
        script,
        `import { drainStdout, processStreams } from ${JSON.stringify(lib)}\n` +
          `for (let i = 0; i < 8; i++) processStreams.stdout("x".repeat(131_071) + "\\n")\n` +
          `await drainStdout()\nprocess.exit(0)\n`,
      )
      // The race only shows when the writer outruns its reader: 24 writers at once, each piped to a
      // reader that starts 50 ms late. A single eager reader let the early-"drain" bug pass locally
      // (CI caught it); this shape truncated the old drain-once code in 20 of 20 runs.
      const children = 24
      const sh = `for i in $(seq 1 ${children}); do ("$0" "$1" | (sleep 0.05; wc -c)) & done; wait`
      const r = spawnSync("sh", ["-c", sh, process.execPath, script], { encoding: "utf8" })
      expect(r.status).toBe(0)
      const counts = r.stdout.trim().split(/\s+/).map(Number)
      expect(counts).toEqual(Array.from({ length: children }, () => 8 * 131_072))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
