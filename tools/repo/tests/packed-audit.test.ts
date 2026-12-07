import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const SCRIPT = resolve(import.meta.dir, "..", "..", "..", "scripts", "check-packed-audit.sh")

/** A project dir holding a lockfile plus a fake `npm` that prints `out` and exits `code`. */
const fixture = (code: number, out: string): { dir: string; env: Record<string, string> } => {
  const root = mkdtempSync(join(tmpdir(), "packed-audit-"))
  const dir = join(root, "project")
  Bun.spawnSync(["mkdir", "-p", dir, join(root, "bin")])
  writeFileSync(join(dir, "package-lock.json"), "{}")
  const npm = join(root, "bin", "npm")
  writeFileSync(npm, `#!/usr/bin/env bash\necho '${out}'\nexit ${code}\n`)
  chmodSync(npm, 0o755)
  return { dir, env: { ...(process.env as Record<string, string>), PATH: `${join(root, "bin")}:${process.env.PATH}` } }
}

const run = (args: string[], env: Record<string, string>) => {
  const r = Bun.spawnSync(["bash", SCRIPT, ...args], { env })
  return { code: r.exitCode, out: `${r.stdout}${r.stderr}` }
}

describe("check-packed-audit", () => {
  const base = process.env as Record<string, string>

  test("skips (exit 0) when the clean-install project is absent", () => {
    const r = run(["/nonexistent/project"], { ...base, REQUIRE_PACKED_AUDIT: "0" })
    expect(r.code).toBe(0)
    expect(r.out).toContain("skipped")
  })

  test("fails when the project is absent and REQUIRE_PACKED_AUDIT=1", () => {
    expect(run(["/nonexistent/project"], { ...base, REQUIRE_PACKED_AUDIT: "1" }).code).toBe(1)
  })

  test("fails on high advisories", () => {
    const f = fixture(1, "17 high severity vulnerabilities")
    const r = run([f.dir], f.env)
    expect(r.code).toBe(1)
    expect(r.out).toContain("high or critical advisories")
  })

  test("passes when npm audit exits 0, moderate output included", () => {
    const f = fixture(0, "12 moderate severity vulnerabilities")
    const r = run([f.dir], f.env)
    expect(r.code).toBe(0)
    expect(r.out).toContain("12 moderate")
  })

  test("registry unreachable skips locally, fails when required", () => {
    const f = fixture(1, "npm error code ENOTFOUND")
    expect(run([f.dir], { ...f.env, REQUIRE_PACKED_AUDIT: "0" }).code).toBe(0)
    expect(run([f.dir], { ...f.env, REQUIRE_PACKED_AUDIT: "1" }).code).toBe(1)
  })
})
