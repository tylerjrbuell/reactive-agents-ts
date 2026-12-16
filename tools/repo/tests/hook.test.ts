import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { main, type Streams } from "../src/cli.ts"
import { preBash } from "../src/commands/hook.ts"
import { classifyBash, loadRules, ruleProblems } from "../src/lib/hook-rules.ts"
import { bashTimeoutFor, rewritePipedTest } from "../src/lib/test-rewrite.ts"
import { mirrorRepo } from "./mirror.ts"

const REPO = resolve(import.meta.dir, "..", "..", "..")
const rules = loadRules(REPO)
const cmdPiped = "bun test a | tail"
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function reasonOf(cmd: string, env: Record<string, string> = {}): string {
  const v = classifyBash(cmd, rules, env)
  if (v.decision === "allow") throw new Error(`expected deny: ${cmd}`)
  return v.reason
}
const allowed = (cmd: string): boolean => classifyBash(cmd, rules, {}).decision === "allow"

function root(rulesJson: string | undefined, checks = false): string {
  const r = mkdtempSync(join(tmpdir(), "repo-hook-"))
  dirs.push(r)
  mkdirSync(join(r, "tools", "repo"), { recursive: true })
  if (rulesJson !== undefined) writeFileSync(join(r, "tools", "repo", "rules.json"), rulesJson)
  if (checks)
    writeFileSync(
      join(r, "tools", "repo", "checks.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: [{ id: "rules-valid", script: "builtin:rules-valid", scope: ["**"], stages: ["ci"], owner: "t", reviewBy: "2027-02-03" }],
      }),
    )
  return r
}
const payload = (command: string): string => JSON.stringify({ tool_input: { command } })

describe("rules", () => {
  test("denies with alternatives", () => {
    expect(reasonOf("timeout 590 bun test packages/x 2>&1 | tail -5")).toContain("bun run repo test packages/x")
    expect(reasonOf("python3 - <<'EOF'\nx = s.replace('a','b')\nEOF")).toContain("use the `Edit` tool")
    expect(reasonOf("sed -i 's/a/b/' packages/core/src/x.ts")).toContain("use the `Edit` tool")
    expect(reasonOf("sed -i 's/a/b/' packages/core/src/x.ts")).toContain("`replace_all: true`")
    expect(reasonOf("sed -i 's/a/b/' packages/core/src/x.ts")).toContain("later attempts this session are denied too")
    expect(reasonOf("echo x >> packages/x/src/a.ts")).toContain("use the `Edit` tool")
    expect(reasonOf("echo x >> packages/x/src/a.ts")).toContain("later attempts this session are denied too")
  })
  test("allows look-alikes", () => {
    for (const c of [
      'echo "bun test | grep"',
      'git commit -m "fix: python3 - replace"',
      "cat <<'EOF' > notes.txt\nsed -i\nEOF",
      "bun test packages/x --timeout 15000",
      "sed -n '1,5p' file",
      "git diff | head",
      "(cd /a && ls)",
      "cd /a",
      "cd packages/core && git status",
      'git commit -m "$(cat <<\'EOF\'\nuse sed -i\nEOF\n)"',
    ])
      expect(allowed(c)).toBe(true)
  })
  test("every deny reason ends with its source", () => {
    for (const r of rules) for (const d of r.examples.deny) expect(reasonOf(d).endsWith(`[source: tools/repo/rules.json#${r.id}]`)).toBe(true)
  })
  test("rules verify themselves", () => {
    expect(ruleProblems(rules)).toEqual([])
    const bad = [{ ...(rules[0] as (typeof rules)[number]), examples: { allow: ["ls"], deny: [] } }]
    expect(ruleProblems(bad)[0]?.next).toBe(`add examples to tools/repo/rules.json#${rules[0]?.id}`)
  })
  test("2,000-char command classifies in <5 ms", () => {
    const cmd = `echo ${"abc 'q' ".repeat(250)}`.slice(0, 2000)
    classifyBash(cmd, rules, {})
    const t = performance.now()
    classifyBash(cmd, rules, {})
    expect(performance.now() - t).toBeLessThan(5 * (Number(process.env.REPO_BUDGET_FACTOR ?? "1") || 1))
  })
})

describe("regressions", () => {
  test("heredoc to filename ending in .sh/.py is not executed", () => {
    for (const body of ["cd /x && ls", "bun test a | tail", "sed -i s/a/b/ f"])
      for (const open of ["cat > f.sh <<'EOF'", "tee run.sh <<EOF", "cat > x.py <<'EOF'"])
        expect(allowed(`${open}\n${body}\nEOF`)).toBe(true)
  })
  test("executed heredocs still count", () => {
    expect(allowed("bash <<EOF\nsed -i s/a/b/ f\nEOF")).toBe(false)
    expect(allowed("cat x | python3 -\nfoo")).toBe(true)
    expect(allowed("timeout 5 python3 - <<EOF\ns.replace('a','b')\nEOF")).toBe(false)
  })
  test("comments are stripped, # elsewhere is not a comment", () => {
    for (const c of ["# bun test | tail", "echo foo # sed -i", "ls\n# cd /x && ls", "echo a#b | wc"]) expect(allowed(c)).toBe(true)
    expect(allowed("echo ${#x} $# | wc; sed -i s/a/b/ f")).toBe(false)
    expect(allowed("echo a#b; bun test x | tail")).toBe(false)
  })
  test("nested quotes inside $() inside double quotes", () => {
    for (const c of [
      'echo "$(echo "bun test | tail")"',
      'git commit -m "$(printf "%s" "see bun test | tail")"',
    ])
      expect(allowed(c)).toBe(true)
    expect(allowed('echo "$(echo "x")" && bun test a | tail')).toBe(false)
  })
  test("perl and awk in-place edits", () => {
    for (const c of ["perl -pi -e 's/a/b/' f", "perl -i f", "perl -pi.bak -e 'x' f", "awk -i inplace '{print}' f"])
      expect(allowed(c)).toBe(false)
    for (const c of ["perl -ne 'print' f", "perl script.pl"]) expect(allowed(c)).toBe(true)
  })
  test("other piped test runners", () => {
    for (const c of ["bun run test | tail", "npm test | tail", "npm run test | tail", "pnpm test | tail", "yarn test | tail"])
      expect(allowed(c)).toBe(false)
    for (const c of ["bun run repo test x", "ls | wc -l", "git log | head", "bun test --help | head", "bun test --version | head"])
      expect(allowed(c)).toBe(true)
  })
  test("piped `test:<name>` scripts are not `bun test` (v0.19.0 gate: `bun run test:install | tail` was denied)", () => {
    for (const c of ["bun run test:install | tail", "bun run test:install 2>&1 | tail -40", "npm run test:install | tail"])
      expect(allowed(c)).toBe(true)
    for (const c of ["bun test x | tail", "bun run test | tail", "bun test packages/x 2>&1 | tail -5"]) expect(allowed(c)).toBe(false)
  })
  test("shell appends to repo files are denied; logs, ignored and outside paths are not", () => {
    const ctx = { root: REPO }
    const deny = (c: string): string | undefined => {
      const v = classifyBash(c, rules, {}, ctx)
      return v.decision === "deny" ? v.ruleId : undefined
    }
    for (const c of [
      "cat >> packages/runtime/src/engine/execute-obs-wiring.ts <<'EOF'\nexport function f() {}\nEOF",
      "echo x >> packages/x/src/a.ts",
      `echo x >> ${REPO}/wiki/Hot.md`,
      "cat x | tee -a packages/x/src/a.ts",
      "tee -ai packages/x/src/a.ts < x",
      "cd packages/core && echo x >> src/a.ts",
    ])
      expect(deny(c)).toBe("no-shell-append")
    for (const c of [
      "echo x >> /tmp/a.log",
      "cmd 2>> .repo-logs/a.log",
      `echo x >> ${REPO}/.repo-logs/a.log`,
      "echo x >> /tmp/claude-1000/scratchpad/new.ts",
      'echo x >> "$W/progress.md"',
      "echo $((a >> 2))",
      "tee packages/x/src/a.ts < x",
      "cat > f.py <<'EOF'\nprint(1 >> 2)\nEOF",
      "node -e 'let a = 1; a >>= 1'",
      "cd /tmp/x && echo x >> a.ts",
      "cd ~/memory; printf '%s\\n' x >> MEMORY.md",
    ])
      expect(deny(c)).toBeUndefined()
  })
  test("appends under a nested .gitignore are allowed (fixture repo, not this checkout's untracked files)", () => {
    // Built from the test's own temp root: an ignore file that exists only on one machine
    // (e.g. an untracked `.superpowers/sdd/.gitignore`) passed locally and failed on CI.
    const r = mkdtempSync(join(tmpdir(), "repo-hook-git-"))
    dirs.push(r)
    expect(spawnSync("git", ["init", "-q", r]).status).toBe(0)
    mkdirSync(join(r, "work", "sdd"), { recursive: true })
    writeFileSync(join(r, "work", "sdd", ".gitignore"), "*\n")
    const ctx = { root: r }
    const ruleOf = (c: string): string | undefined => {
      const v = classifyBash(c, rules, {}, ctx)
      return v.decision === "deny" ? v.ruleId : undefined
    }
    expect(ruleOf("echo x >> work/sdd/p/progress.md")).toBeUndefined()
    expect(ruleOf(`echo x >> ${r}/work/sdd/p/progress.md`)).toBeUndefined()
    expect(ruleOf("echo x >> work/src/a.ts")).toBe("no-shell-append")
  })
  test("GIT_DIR exported by a git hook does not flip ignored appends to denied (pre-commit rules-valid)", () => {
    // Inside a git hook GIT_DIR is set; `git -C <subdir> check-ignore` then treats <subdir> as the work
    // tree, so `.repo-logs/x.log` looked tracked and the rules-valid allow examples failed the commit.
    const r = mkdtempSync(join(tmpdir(), "repo-hook-gitdir-"))
    dirs.push(r)
    expect(spawnSync("git", ["init", "-q", r]).status).toBe(0)
    writeFileSync(join(r, ".gitignore"), ".repo-logs/\n")
    mkdirSync(join(r, ".repo-logs"), { recursive: true })
    mkdirSync(join(r, "src"), { recursive: true })
    writeFileSync(join(r, "src", "a.ts"), "export const a = 1\n")
    expect(spawnSync("git", ["-C", r, "add", "src/a.ts", ".gitignore"]).status).toBe(0)
    // Bun's child_process ignores runtime `process.env` edits, so GIT_DIR must be in a child's start env.
    const script = [
      `import { classifyBash, loadRules } from ${JSON.stringify(join(REPO, "tools/repo/src/lib/hook-rules.ts"))}`,
      `const rules = loadRules(${JSON.stringify(REPO)})`,
      `const cmds = ["bun run build >> .repo-logs/b.log 2>&1", "cmd &>> .repo-logs/c.log", "echo x >> src/a.ts"]`,
      `console.log(JSON.stringify(cmds.map((c) => { const v = classifyBash(c, rules, {}, { root: ${JSON.stringify(r)} }); return v.decision === "deny" ? v.ruleId : null })))`,
    ].join("\n")
    const env = { ...process.env, GIT_DIR: join(r, ".git"), GIT_INDEX_FILE: join(r, ".git", "index") }
    const child = spawnSync(process.execPath, ["-e", script], { cwd: r, env, encoding: "utf8", timeout: 30_000 })
    expect(child.stderr).toBe("")
    expect(JSON.parse(child.stdout.trim())).toEqual([null, null, "no-shell-append"])
  })
  test("alternative lists up to 3 paths", () => {
    expect(reasonOf("bun test a b c d | tail")).toContain("`bun run repo test a b c`")
    expect(reasonOf("bun test a b | tail")).toContain("`bun run repo test a b`")
  })
})

describe("override", () => {
  test("env with reason allows and logs", () => {
    const r = root(readFileSync(join(REPO, "tools/repo/rules.json"), "utf8"))
    expect(preBash(r, payload(cmdPiped), { REPO_ALLOW: "no-piped-test", REPO_ALLOW_REASON: "x" })).toBeUndefined()
    const line = JSON.parse(readFileSync(join(r, ".repo-logs", "overrides.jsonl"), "utf8").trim()) as Record<string, string>
    expect(line.ruleId).toBe("no-piped-test")
    expect(line.reason).toBe("x")
    expect(line.command).toBe(cmdPiped)
    expect(typeof line.ts).toBe("string")
  })
  test("command-prefix form works", () => {
    expect(classifyBash(`REPO_ALLOW=no-piped-test REPO_ALLOW_REASON="why not" ${cmdPiped}`, rules, {}).decision).toBe("allow")
    expect(classifyBash(`FOO=1 ${cmdPiped}`, rules, {}).decision).toBe("deny")
  })
  test("no reason still denies and says how to override", () => {
    expect(classifyBash(cmdPiped, rules, { REPO_ALLOW: "no-piped-test" }).decision).toBe("deny")
    expect(reasonOf(cmdPiped)).toContain("REPO_ALLOW=no-piped-test REPO_ALLOW_REASON=")
  })
})

describe("piped bun test rewrite", () => {
  const R = "/repo"
  const cmd = (c: string): string | undefined => rewritePipedTest(c, R)?.command
  test("plain shapes become repo test", () => {
    expect(cmd("bun test a b | tail -30")).toBe("bun run repo test a b")
    expect(cmd("cd /repo; bun test packages/x --timeout 15000 2>&1 | tail -5")).toBe("bun run repo test packages/x --timeout 15000")
    expect(cmd("cd /repo/ && timeout 590 bun test p/x.test.ts --timeout=20000 | grep -E 'pass|fail' | head -4")).toBe(
      "bun run repo test p/x.test.ts --timeout 20000 --max-seconds 590",
    )
    expect(cmd(`bun test p -t "eq fails" | tail`)).toBe("bun run repo test p -t 'eq fails'")
    expect(cmd("cd /repo/packages/trace && bun test tests/a.test.ts 2>&1 | /usr/bin/grep -a fail")).toBe(
      "bun run repo test packages/trace/tests/a.test.ts",
    )
    expect(cmd("bun test /repo/packages/x/a.test.ts | tail")).toBe("bun run repo test packages/x/a.test.ts")
  })
  test("anything else is left to the deny", () => {
    for (const c of [
      "bun test | tail",
      "bun test a --bail | tail",
      "cd packages/core; bun test a | tail",
      "bun test a | tail; git status",
      "bun test a && echo ok | tail",
      "bun test a | sort",
      "bun test a | tail > out.txt",
      "bun test $(ls x) | tail",
      "FOO=1 bun test a | tail",
      "cd /repo/packages/x; bun test seam | tail",
      "cd /elsewhere; bun test a | tail",
    ])
      expect(cmd(c)).toBeUndefined()
  })
  test("hook allows with updatedInput, keeps other input and raises the Bash timeout", () => {
    const r = mirrorRepo()
    const out = preBash(r, JSON.stringify({ tool_input: { command: cmdPiped, description: "d", timeout: 1000 } }), {})
    const doc = JSON.parse(out as string) as { hookSpecificOutput: { permissionDecision: string; updatedInput: Record<string, unknown> } }
    expect(doc.hookSpecificOutput.permissionDecision).toBe("allow")
    expect(doc.hookSpecificOutput.updatedInput).toEqual({ command: "bun run repo test a", description: "d", timeout: bashTimeoutFor(600) })
    const line = JSON.parse(readFileSync(join(r, ".repo-logs", "denies.jsonl"), "utf8").trim().split("\n").at(-1) as string) as Record<string, string>
    expect(line.mode).toBe("rewrite")
  })
})

describe("fail open / closed", () => {
  test("malformed rules.json: hook allows and logs; check --all exits 1", async () => {
    const r = root("{ not json", true)
    expect(preBash(r, payload(cmdPiped), {})).toBeUndefined()
    expect(existsSync(join(r, ".repo-logs", "hook-errors.jsonl"))).toBe(true)
    let err = ""
    const s: Streams = { stdout: () => undefined, stderr: (t) => void (err += t) }
    expect(await main(["check", "--all", "--root", r], s)).toBe(1)
    expect(err).toContain("rules-valid")
  })
  test("garbage stdin allows", () => {
    expect(preBash(root(undefined), "garbage", {})).toBeUndefined()
  })
  test("deny JSON shape", () => {
    // `--bail` is outside the rewritable shape, so the deny stands.
    const out = preBash(mirrorRepo(), payload("bun test a --bail | tail"), {})
    const doc = JSON.parse(out as string) as { hookSpecificOutput: Record<string, string> }
    expect(doc.hookSpecificOutput.hookEventName).toBe("PreToolUse")
    expect(doc.hookSpecificOutput.permissionDecision).toBe("deny")
    expect(doc.hookSpecificOutput.permissionDecisionReason).toContain("[source: tools/repo/rules.json#no-piped-test]")
  })
})
