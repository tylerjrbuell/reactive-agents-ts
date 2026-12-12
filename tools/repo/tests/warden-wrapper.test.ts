import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { REPO_ROOT } from "./mirror.ts"

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function makeStubCli(): string {
  const dir = mkdtempSync(join(tmpdir(), "warden-wrapper-"))
  dirs.push(dir)
  const stub = join(dir, "warden.mjs")
  writeFileSync(
    stub,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs"
let stdin = ""
try { stdin = readFileSync(0, "utf8") } catch {}
console.log(JSON.stringify({
  argv: process.argv.slice(2),
  projectDir: process.env.WARDEN_PROJECT_DIR ?? null,
  cwd: process.cwd(),
  stdin,
}))
`,
  )
  chmodSync(stub, 0o755)
  return stub
}

function extractSha(relPath: string): string | null {
  const text = readFileSync(join(REPO_ROOT, relPath), "utf8")
  const m = text.match(/WARDENS_SHA="(?:\$\{WARDENS_SHA:-)?([0-9a-f]{40})\}?"/)
  return m?.[1] ?? null
}

describe("wardens wrapper and Antigravity hook config", () => {
  test("scripts/warden.sh and scripts/check-wardens.sh pin the same 40-char WARDENS_SHA", () => {
    const wrapperSha = extractSha("scripts/warden.sh")
    const checkSha = extractSha("scripts/check-wardens.sh")
    expect(wrapperSha).toMatch(/^[0-9a-f]{40}$/)
    expect(checkSha).toBe(wrapperSha)
  })

  test(".agents/hooks.json follows Antigravity hook schema and resolves ../scripts/warden.sh", () => {
    const hooksPath = join(REPO_ROOT, ".agents", "hooks.json")
    const doc = JSON.parse(readFileSync(hooksPath, "utf8")) as {
      wardens: {
        PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string; timeout?: number }> }>
        Stop: Array<{ type: string; command: string; timeout?: number }>
      }
    }
    expect(doc.wardens).toBeDefined()
    expect(doc.wardens.PreToolUse.length).toBeGreaterThan(0)
    expect(doc.wardens.Stop.length).toBeGreaterThan(0)

    const pre = doc.wardens.PreToolUse[0]!
    for (const tool of ["edit_file", "write_file", "run_command", "invoke_subagent"]) {
      expect(pre.matcher.split("|")).toContain(tool)
    }
    expect(pre.hooks[0]?.command).toContain("../scripts/warden.sh hook pre-tool --harness antigravity")
    expect(doc.wardens.Stop[0]?.command).toContain("../scripts/warden.sh hook subagent-stop --harness antigravity")

    // Antigravity runs hook commands with cwd = directory containing hooks.json (.agents/).
    expect(existsSync(resolve(REPO_ROOT, ".agents", "../scripts/warden.sh"))).toBe(true)
  })

  test("scripts/warden.sh forwards args, stdin, and WARDEN_PROJECT_DIR using WARDENS_CLI override", () => {
    const stub = makeStubCli()
    const payload = JSON.stringify({
      toolCall: { name: "edit_file", args: { Path: "scripts/warden.sh" } },
      agentType: "tooling-warden",
    })
    const res = spawnSync("bash", ["../scripts/warden.sh", "hook", "pre-tool", "--harness", "antigravity"], {
      cwd: join(REPO_ROOT, ".agents"),
      env: { ...process.env, WARDENS_CLI: stub, WARDEN_PROJECT_DIR: "" },
      input: payload,
      encoding: "utf8",
    })
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout) as {
      argv: string[]
      projectDir: string | null
      stdin: string
    }
    expect(parsed.argv).toEqual(["hook", "pre-tool", "--harness", "antigravity"])
    expect(parsed.projectDir).toBe(REPO_ROOT)
    expect(parsed.stdin).toBe(payload)
  })

  test("scripts/warden.sh --resolve prints WARDENS_CLI when present", () => {
    const stub = makeStubCli()
    const res = spawnSync("bash", [join(REPO_ROOT, "scripts/warden.sh"), "--resolve"], {
      cwd: REPO_ROOT,
      env: { ...process.env, WARDENS_CLI: stub },
      encoding: "utf8",
    })
    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe(stub)
  })

  test("scripts/warden.sh fails open for hook and fails closed for CLI commands when WARDENS_CLI is missing", () => {
    const missing = join(tmpdir(), "nonexistent-warden-cli-for-test.mjs")
    const hookRes = spawnSync("bash", [join(REPO_ROOT, "scripts/warden.sh"), "hook", "pre-tool", "--harness", "antigravity"], {
      cwd: REPO_ROOT,
      env: { ...process.env, WARDENS_CLI: missing },
      input: "{}",
      encoding: "utf8",
    })
    expect(hookRes.status).toBe(0)

    const cliRes = spawnSync("bash", [join(REPO_ROOT, "scripts/warden.sh"), "doctor", "--strict"], {
      cwd: REPO_ROOT,
      env: { ...process.env, WARDENS_CLI: missing },
      encoding: "utf8",
    })
    expect(cliRes.status).toBe(1)
    expect(cliRes.stderr).toContain("WARDENS_CLI not found")
  })

  test("scripts/check-wardens.sh passes doctor --strict --root <repo> and skips when CLI cannot be resolved", () => {
    const stub = makeStubCli()
    const okRes = spawnSync("bash", [join(REPO_ROOT, "scripts/check-wardens.sh")], {
      cwd: REPO_ROOT,
      env: { ...process.env, WARDENS_CLI: stub },
      encoding: "utf8",
    })
    expect(okRes.status).toBe(0)
    const parsed = JSON.parse(okRes.stdout) as { argv: string[] }
    expect(parsed.argv).toEqual(["doctor", "--strict", "--root", REPO_ROOT])

    const skipRes = spawnSync("bash", [join(REPO_ROOT, "scripts/check-wardens.sh")], {
      cwd: REPO_ROOT,
      env: { ...process.env, WARDENS_CLI: join(tmpdir(), "nonexistent-warden-cli-for-test.mjs") },
      encoding: "utf8",
    })
    expect(skipRes.status).toBe(0)
    expect(skipRes.stdout).toContain("check-wardens: SKIPPED")
  })
})
