import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { main, type Streams } from "../src/cli.ts"
import { builtins } from "../src/lib/builtins.ts"
import { loadChecks } from "../src/lib/manifest.ts"
import {
  capText,
  declaredWardens,
  LESSONS_HEADING,
  loadMemory,
  measure,
  MEMORY_MAX_BYTES,
  MEMORY_MAX_LINES,
  mergeLessons,
  promoteMemory,
  PROPOSAL_MAX_CHARS,
  reportProposals,
  SECRET_PATTERN_SOURCE,
  storeProblems,
  validateProposals,
} from "../src/lib/warden-memory.ts"
import { REPO_ROOT } from "./mirror.ts"

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** Fake key built at runtime, so this file never carries a literal the pre-commit secret scan would flag. */
const FAKE_KEY = `${"sk-"}${"proj-"}${"a".repeat(24)}`

/** A temp repo root with a two-warden `.claude/wardens.yaml` and optional memory files (`<warden>/<file>` -> text). */
function fixture(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "warden-memory-"))
  dirs.push(root)
  mkdirSync(join(root, ".claude"), { recursive: true })
  writeFileSync(
    join(root, ".claude", "wardens.yaml"),
    "version: 1\nmode: warn\nwardens:\n  kernel-warden:\n    kind: domain\n  tooling-warden:\n    kind: domain\n    run:\n      - bun run repo\n",
  )
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, ".claude", "wardens", "memory", rel)
    mkdirSync(join(p, ".."), { recursive: true })
    writeFileSync(p, text)
  }
  return root
}

const memFile = (root: string, warden: string): string => join(root, ".claude", "wardens", "memory", warden, "MEMORY.md")
const linesOf = (n: number, prefix = "- line"): string => `${Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n")}\n`

describe("declared wardens", () => {
  test("reads the keys under `wardens:` in .claude/wardens.yaml", () => {
    expect(declaredWardens(fixture())).toEqual(["kernel-warden", "tooling-warden"])
  })
  test("no wardens.yaml -> none declared", () => {
    const root = mkdtempSync(join(tmpdir(), "warden-memory-empty-"))
    dirs.push(root)
    expect(declaredWardens(root)).toEqual([])
  })
})

describe("measure and capText", () => {
  test("counts lines (trailing newline is not an extra line) and utf8 bytes", () => {
    expect(measure("")).toEqual({ lines: 0, bytes: 0 })
    expect(measure("a\nb\n")).toEqual({ lines: 2, bytes: 4 })
    expect(measure("a\nb")).toEqual({ lines: 2, bytes: 3 })
    expect(measure("é\n").bytes).toBe(3)
  })
  test("cuts on a line boundary at the line cap", () => {
    const c = capText(linesOf(MEMORY_MAX_LINES + 5))
    expect(c.truncated).toBe(true)
    expect(c.omittedLines).toBe(5)
    expect(measure(c.text).lines).toBe(MEMORY_MAX_LINES)
    expect(c.text.endsWith(`- line ${MEMORY_MAX_LINES}\n`)).toBe(true)
  })
  test("cuts on a line boundary at the byte cap", () => {
    const long = `- ${"x".repeat(1000)}`
    const c = capText(`${Array.from({ length: 10 }, () => long).join("\n")}\n`)
    expect(c.truncated).toBe(true)
    expect(measure(c.text).bytes).toBeLessThanOrEqual(MEMORY_MAX_BYTES)
    expect(c.text.split("\n").filter((l) => l.length > 0).every((l) => l === long)).toBe(true)
  })
  test("text within the cap is returned whole", () => {
    expect(capText("a\nb\n")).toEqual({ text: "a\nb\n", truncated: false, omittedLines: 0 })
  })
})

describe("loadMemory", () => {
  test("load cap: an oversize MEMORY.md prints at most the cap, marked truncated", () => {
    const root = fixture({ "kernel-warden/MEMORY.md": linesOf(MEMORY_MAX_LINES + 20) })
    const r = loadMemory(root, "kernel-warden")
    expect(r.kind).toBe("memory")
    if (r.kind !== "memory") return
    expect(r.truncated).toBe(true)
    expect(r.omittedLines).toBe(20)
    expect(measure(r.text).lines).toBe(MEMORY_MAX_LINES)
  })
  test("missing memory: a declared warden with no MEMORY.md -> empty", () => {
    expect(loadMemory(fixture(), "kernel-warden")).toEqual({
      kind: "empty",
      warden: "kernel-warden",
      path: ".claude/wardens/memory/kernel-warden/MEMORY.md",
    })
  })
  test("unknown warden: not declared, or a path-traversal name -> unknown", () => {
    const root = fixture()
    expect(loadMemory(root, "no-such-warden").kind).toBe("unknown")
    expect(loadMemory(root, "../kernel-warden").kind).toBe("unknown")
    expect(loadMemory(root, "").kind).toBe("unknown")
  })
  test("lists topic notes beside MEMORY.md, sorted, MEMORY.md excluded", () => {
    const root = fixture({ "tooling-warden/MEMORY.md": "# m\n", "tooling-warden/hooks.md": "h\n", "tooling-warden/bash.md": "b\n", "tooling-warden/x.txt": "no\n" })
    const r = loadMemory(root, "tooling-warden")
    expect(r.kind === "memory" && r.topics).toEqual(["bash.md", "hooks.md"])
  })
})

describe("validateProposals", () => {
  test("absent or null -> ok, nothing to promote", () => {
    expect(validateProposals(undefined)).toEqual({ ok: true, proposals: [] })
    expect(validateProposals(null)).toEqual({ ok: true, proposals: [] })
  })
  test("valid list -> trimmed proposals; a lone `none` counts as empty", () => {
    expect(validateProposals(["  use repo find, not grep -r  ", "b"])).toEqual({ ok: true, proposals: ["use repo find, not grep -r", "b"] })
    expect(validateProposals(["None"])).toEqual({ ok: true, proposals: [] })
  })
  test("oversize proposal -> error naming the limit", () => {
    const r = validateProposals(["x".repeat(PROPOSAL_MAX_CHARS + 1)])
    expect(r.ok).toBe(false)
    expect(!r.ok && r.errors[0]).toContain(`${PROPOSAL_MAX_CHARS}`)
    expect(validateProposals(["x".repeat(PROPOSAL_MAX_CHARS)]).ok).toBe(true)
  })
  test("secret pattern -> error that does not echo the secret", () => {
    const r = validateProposals([`key is ${FAKE_KEY}`])
    expect(r.ok).toBe(false)
    expect(!r.ok && r.errors[0]).toContain("secret")
    expect(!r.ok && r.errors.join("\n")).not.toContain(FAKE_KEY)
  })
  test("malformed: not a list, non-string, multi-line, empty, more than 3", () => {
    const bad = (v: unknown): string[] => {
      const r = validateProposals(v)
      return r.ok ? [] : [...r.errors]
    }
    expect(bad("one string")[0]).toContain("must be a list")
    expect(bad({ a: 1 })[0]).toContain("must be a list")
    expect(bad([42])[0]).toContain("must be a string")
    expect(bad(["line one\nline two"])[0]).toContain("single line")
    expect(bad(["   "])[0]).toContain("empty")
    expect(bad(["a", "b", "c", "d"])[0]).toContain("at most 3")
  })
})

describe("secret pattern has one source", () => {
  test("SECRET_PATTERN_SOURCE equals .githooks/pre-commit secret_patterns", () => {
    const hook = readFileSync(join(REPO_ROOT, ".githooks", "pre-commit"), "utf8")
    expect(hook).toContain(`secret_patterns='${SECRET_PATTERN_SOURCE}'`)
  })
})

describe("reportProposals", () => {
  const report = (extra: string): string =>
    `prose\n\`\`\`yaml\nupward-report:\n  status: completed\n  confidence: 0.5\n  escalation-required: false\n${extra}\`\`\`\n`
  test("reads memory-proposals from the last upward-report block", () => {
    expect(reportProposals(report('  memory-proposals:\n    - "lesson one"\n'))).toEqual({ ok: true, proposals: ["lesson one"] })
  })
  test("no key -> ok, empty; no block -> error", () => {
    expect(reportProposals(report(""))).toEqual({ ok: true, proposals: [] })
    expect(reportProposals("just prose").ok).toBe(false)
  })
})

describe("mergeLessons", () => {
  test("creates the file and the Lessons heading when absent", () => {
    const r = mergeLessons(null, ["a", "b"], "kernel-warden")
    expect(r.ok && r.text).toBe(`# kernel-warden memory\n\n${LESSONS_HEADING}\n\n- a\n- b\n`)
  })
  test("appends a Lessons section to a file that lacks one", () => {
    const r = mergeLessons("# kernel-warden memory\n\nIntro.\n", ["a"], "kernel-warden")
    expect(r.ok && r.text).toBe(`# kernel-warden memory\n\nIntro.\n\n${LESSONS_HEADING}\n\n- a\n`)
  })
  test("inserts at the end of the Lessons section, before the next heading", () => {
    const r = mergeLessons(`# m\n\n${LESSONS_HEADING}\n\n- old\n\n## Other\n\n- keep\n`, ["new"], "kernel-warden")
    expect(r.ok && r.text).toBe(`# m\n\n${LESSONS_HEADING}\n\n- old\n- new\n\n## Other\n\n- keep\n`)
  })
  test("promote dedupe: skips lessons already present and repeats within the batch", () => {
    const r = mergeLessons(`# m\n\n${LESSONS_HEADING}\n\n- old\n`, ["old", "new", "new"], "kernel-warden")
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.added).toEqual(["new"])
    expect(r.skipped).toEqual(["old", "new"])
    expect(r.text).toBe(`# m\n\n${LESSONS_HEADING}\n\n- old\n- new\n`)
  })
  test("promote over-cap refusal: fails instead of truncating", () => {
    const r = mergeLessons(linesOf(MEMORY_MAX_LINES - 1), ["one more"], "kernel-warden")
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error).toContain(`${MEMORY_MAX_LINES} lines`)
  })
})

describe("promoteMemory", () => {
  test("writes the merged file", () => {
    const root = fixture()
    const r = promoteMemory(root, "kernel-warden", ["a"])
    expect(r.ok).toBe(true)
    expect(readFileSync(memFile(root, "kernel-warden"), "utf8")).toContain("- a\n")
  })
  test("over cap: writes nothing, the file is byte-identical", () => {
    const before = linesOf(MEMORY_MAX_LINES)
    const root = fixture({ "kernel-warden/MEMORY.md": before })
    expect(promoteMemory(root, "kernel-warden", ["x"]).ok).toBe(false)
    expect(readFileSync(memFile(root, "kernel-warden"), "utf8")).toBe(before)
  })
  test("unknown warden: refuses and creates no directory", () => {
    const root = fixture()
    expect(promoteMemory(root, "../evil", ["x"]).ok).toBe(false)
    expect(existsSync(join(root, ".claude", "wardens", "evil"))).toBe(false)
  })
  test("invalid proposal: refuses, writes nothing", () => {
    const root = fixture()
    expect(promoteMemory(root, "kernel-warden", ["a\nb"]).ok).toBe(false)
    expect(existsSync(memFile(root, "kernel-warden"))).toBe(false)
  })
})

describe("storeProblems (warden-memory gate)", () => {
  test("no store -> no problems", () => {
    expect(storeProblems(fixture())).toEqual([])
  })
  test("clean store -> no problems", () => {
    expect(storeProblems(fixture({ "kernel-warden/MEMORY.md": "# m\n", "kernel-warden/topic.md": "t\n" }))).toEqual([])
  })
  test("flags a dir that names no declared warden, an over-cap MEMORY.md and a secret in any file", () => {
    const root = fixture({
      "ghost-warden/MEMORY.md": "# m\n",
      "kernel-warden/MEMORY.md": linesOf(MEMORY_MAX_LINES + 1),
      "tooling-warden/topic.md": `a\nleaked ${FAKE_KEY}\n`,
    })
    const msgs = storeProblems(root).map((p) => `${p.path}: ${p.message}`)
    expect(msgs.some((m) => m.startsWith(".claude/wardens/memory/ghost-warden:") && m.includes("declared warden"))).toBe(true)
    expect(msgs.some((m) => m.startsWith(".claude/wardens/memory/kernel-warden/MEMORY.md:") && m.includes(`${MEMORY_MAX_LINES + 1} lines`))).toBe(true)
    expect(msgs.some((m) => m.startsWith(".claude/wardens/memory/tooling-warden/topic.md:2:") && m.includes("secret"))).toBe(true)
    expect(msgs.join("\n")).not.toContain(FAKE_KEY)
  })
  test("flags an over-byte-cap MEMORY.md", () => {
    const root = fixture({ "kernel-warden/MEMORY.md": `${"y".repeat(MEMORY_MAX_BYTES + 1)}\n` })
    expect(storeProblems(root).map((p) => p.message).join("\n")).toContain(`${MEMORY_MAX_BYTES} bytes`)
  })
})

describe("warden-memory builtin gate", () => {
  const gate = builtins["warden-memory"]
  const entry = loadChecks(REPO_ROOT).find((c) => c.id === "warden-memory")
  test("registered in checks.json as a fast pre-commit + ci builtin", () => {
    expect(entry?.script).toBe("builtin:warden-memory")
    expect(entry?.stages).toEqual(["pre-commit", "ci"])
    expect(entry?.scope).toContain(".claude/wardens/memory/**")
  })
  test("passes a clean store, fails with a next: hint on a problem", () => {
    expect(gate).toBeDefined()
    if (gate === undefined || entry === undefined) return
    const ctx = { today: "2026-12-16", commandNames: [] }
    expect(gate(fixture({ "kernel-warden/MEMORY.md": "# m\n" }), entry, ctx).ok).toBe(true)
    const bad = gate(fixture({ "ghost/MEMORY.md": "# m\n" }), entry, ctx)
    expect(bad.ok).toBe(false)
    expect(bad.output).toContain(".claude/wardens/memory/ghost")
    expect(bad.next).toBeDefined()
  })
})

describe("repo warden-memory command", () => {
  function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = ""
    let err = ""
    const s: Streams = { stdout: (t) => void (out += t), stderr: (t) => void (err += t) }
    return main(argv, s).then((code) => ({ code, out, err }))
  }
  function reportFile(root: string, proposals: string): string {
    const p = join(root, "report.md")
    writeFileSync(p, `upward-report:\n  status: completed\n  confidence: 0.5\n  escalation-required: false\n  memory-proposals:\n${proposals}`)
    return p
  }
  test("load: memory printed, next: last", async () => {
    const root = fixture({ "kernel-warden/MEMORY.md": "# kernel-warden memory\n\n- lesson\n", "kernel-warden/traps.md": "t\n" })
    const r = await run(["warden-memory", "load", "kernel-warden", "--root", root])
    expect(r.code).toBe(0)
    expect(r.out).toContain("- lesson")
    expect(r.out).toContain("topics: traps.md")
    expect(r.out.trimEnd().split("\n").pop()).toStartWith("next:")
  })
  test("load: no memory -> exit 0, one line", async () => {
    const r = await run(["warden-memory", "load", "kernel-warden", "--root", fixture()])
    expect(r.code).toBe(0)
    expect(r.out.trimEnd().split("\n")).toHaveLength(1)
    expect(r.out).toContain("no memory yet for kernel-warden")
  })
  test("load: unknown warden -> exit 1", async () => {
    const r = await run(["warden-memory", "load", "no-such-warden", "--root", fixture()])
    expect(r.code).toBe(1)
    expect(r.err).toContain("no-such-warden")
  })
  test("load: truncated memory is marked", async () => {
    const root = fixture({ "kernel-warden/MEMORY.md": linesOf(MEMORY_MAX_LINES + 3) })
    const r = await run(["warden-memory", "load", "kernel-warden", "--root", root])
    expect(r.code).toBe(0)
    expect(r.out).toContain("truncated: 3 more line(s)")
    expect(r.out).not.toContain(`- line ${MEMORY_MAX_LINES + 1}\n`)
  })
  test("promote: merges the report's proposals, --only picks by 1-based index", async () => {
    const root = fixture()
    const p = reportFile(root, '    - "first"\n    - "second"\n    - "third"\n')
    const r = await run(["warden-memory", "promote", "kernel-warden", p, "--only", "1,3", "--root", root])
    expect(r.code).toBe(0)
    const text = readFileSync(memFile(root, "kernel-warden"), "utf8")
    expect(text).toContain("- first\n- third\n")
    expect(text).not.toContain("second")
  })
  test("promote: --only out of range -> exit 2, nothing written", async () => {
    const root = fixture()
    const p = reportFile(root, '    - "first"\n')
    expect((await run(["warden-memory", "promote", "kernel-warden", p, "--only", "2", "--root", root])).code).toBe(2)
    expect(existsSync(memFile(root, "kernel-warden"))).toBe(false)
  })
  test("promote: invalid proposals -> exit 1, nothing written", async () => {
    const root = fixture()
    const p = reportFile(root, `    - "${FAKE_KEY}"\n`)
    expect((await run(["warden-memory", "promote", "kernel-warden", p, "--root", root])).code).toBe(1)
    expect(existsSync(memFile(root, "kernel-warden"))).toBe(false)
  })
  test("validate: exit 0 for a clean report, 1 for a bad proposal", async () => {
    const root = fixture()
    expect((await run(["warden-memory", "validate", reportFile(root, '    - "ok"\n'), "--root", root])).code).toBe(0)
    expect((await run(["warden-memory", "validate", reportFile(root, '    - "a"\n    - "b"\n    - "c"\n    - "d"\n'), "--root", root])).code).toBe(1)
  })
  test("check: exit 1 on a store problem, 0 when clean", async () => {
    expect((await run(["warden-memory", "check", "--root", fixture({ "ghost/MEMORY.md": "x\n" })])).code).toBe(1)
    expect((await run(["warden-memory", "check", "--root", fixture()])).code).toBe(0)
  })
  test("bad subcommand -> exit 2", async () => {
    expect((await run(["warden-memory", "bogus"])).code).toBe(2)
    expect((await run(["warden-memory"])).code).toBe(2)
  })
})
