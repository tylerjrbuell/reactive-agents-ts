import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { main, type Streams } from "../src/cli.ts"
import { changedChunks, ciEnv, selectSteps, UNREACHABLE_OLLAMA, WORKFLOW } from "../src/commands/ci.ts"
import { withoutRepoPinningGitEnv } from "../src/lib/git-env.ts"
import { orderJobs, planFromWorkflow, type CiStep } from "../src/lib/ci-plan.ts"

const REPO = resolve(import.meta.dir, "..", "..", "..")

function capture(): { s: Streams; out: () => string; err: () => string } {
  let o = ""
  let e = ""
  return { s: { stdout: (t) => void (o += t), stderr: (t) => void (e += t) }, out: () => o, err: () => e }
}

const wf = (jobs: string): string => `on: push\njobs:\n${jobs}`
const job = (id: string, steps: string): string => `  ${id}:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`

describe("planFromWorkflow", () => {
  test("the real ci.yml maps with no unknown step", () => {
    const plan = planFromWorkflow(readFileSync(join(REPO, WORKFLOW), "utf8"))
    const runs = plan.jobs.flatMap((j) => j.steps)
    const shards = runs.filter((s) => s.run.startsWith("bun run scripts/test-shard.ts --shard "))
    expect(shards).toHaveLength(5)
    expect(shards.map((s) => s.run)).toEqual([
      "bun run scripts/test-shard.ts --shard 1/5",
      "bun run scripts/test-shard.ts --shard 2/5",
      "bun run scripts/test-shard.ts --shard 3/5",
      "bun run scripts/test-shard.ts --shard 4/5",
      "bun run scripts/test-shard.ts --shard 5/5",
    ])
    for (const shard of shards) expect(shard.env.REPO_BUDGET_FACTOR).toBe("3")
    const testJobs = plan.jobs.filter((j) => j.matrixOf === "test")
    expect(testJobs).toHaveLength(5)
    for (const tj of testJobs) {
      const metricsIdx = tj.steps.findIndex((s) => s.cwd === "apps/docs" && s.run === "bun run metrics")
      const shardIdx = tj.steps.findIndex((s) => s.run.startsWith("bun run scripts/test-shard.ts --shard "))
      expect(metricsIdx).toBeGreaterThan(-1)
      expect(metricsIdx).toBeLessThan(shardIdx)
    }
    expect(runs.some((s) => s.run === "bun run repo check --all")).toBe(true)
    expect(runs.some((s) => s.run === "bun run typecheck")).toBe(true)
    const buildJob = plan.jobs.find((j) => j.id === "build")
    expect(buildJob?.steps.map((s) => s.run)).not.toContain("bun run docs:build")
    expect(buildJob?.steps.map((s) => s.run)).not.toContain("bun run build:apps")
    expect(plan.bunVersion).toMatch(/^\d+\.\d+\.\d+$/)
    const skipped = plan.jobs.flatMap((j) => j.skipped.map((s) => s.reason))
    expect(skipped.some((r) => r.includes("pull_request"))).toBe(true)
    expect(selectSteps(plan, { kind: "full", only: "test" }).filter((i) => "step" in i && i.step.run.includes("test-shard.ts"))).toHaveLength(5)
    expect(selectSteps(plan, { kind: "full", only: "test[1]" }).filter((i) => "step" in i && i.step.run.includes("test-shard.ts"))).toHaveLength(1)
    expect(selectSteps(plan, { kind: "fast", testDirs: ["tools/repo"] }).at(-1)).toEqual({
      step: expect.objectContaining({ job: "fast", run: "bun test ./tools/repo" }),
    })
  })
  test("maps run steps with working-directory and env; handled actions add no step", () => {
    const plan = planFromWorkflow(
      wf(
        job(
          "a",
          [
            "      - uses: actions/checkout@abc # v4",
            "      - uses: oven-sh/setup-bun@abc\n        with:\n          bun-version: \"1.3.10\"",
            "      - run: bun run metrics\n        working-directory: apps/docs\n        env:\n          X: \"1\"",
          ].join("\n"),
        ),
      ),
    )
    expect(plan.bunVersion).toBe("1.3.10")
    expect(plan.jobs[0]?.steps).toEqual([{ job: "a", name: "bun run metrics", run: "bun run metrics", cwd: "apps/docs", env: { X: "1" } }])
  })
  test("anything unmappable throws with the job and step", () => {
    expect(() => planFromWorkflow(wf(job("a", "      - uses: some/action@v1")))).toThrow(/job a .*some\/action/)
    expect(() => planFromWorkflow(wf(job("a", "      - run: x\n        if: github.ref == 'main'")))).toThrow(/not understood/)
    expect(() => planFromWorkflow(wf(job("a", "      - run: echo ${{ secrets.X }}")))).toThrow(/GitHub expression/)
    expect(() => planFromWorkflow(wf(job("a", "      - run: x\n        shell: pwsh")))).toThrow(/shell pwsh/)
    expect(() => planFromWorkflow(wf(`  a:\n    env:\n      K: v\n    steps:\n      - run: x`))).toThrow(/job-level env/)
    expect(() => planFromWorkflow(`env:\n  K: v\n${wf(job("a", "      - run: x"))}`)).toThrow(/workflow-level env/)
  })
  test("PR-only steps and network actions are skipped with a reason", () => {
    const plan = planFromWorkflow(
      wf(job("a", "      - run: x\n        if: github.event_name == 'pull_request'\n      - uses: lycheeverse/lychee-action@abc")),
    )
    expect(plan.jobs[0]?.steps).toEqual([])
    expect(plan.jobs[0]?.skipped.map((s) => s.reason)).toEqual([expect.stringContaining("pull_request"), expect.stringContaining("network")])
  })
  test("PR-only jobs are skipped and push-guarded dependent jobs run", () => {
    const plan = planFromWorkflow(
      wf(
        [
          "  changes:\n    if: github.event_name == 'pull_request'\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo filter",
          "  docs:\n    needs: changes\n    if: ${{ !cancelled() && (github.event_name == 'push' || needs.changes.outputs.docs == 'true') }}\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun run docs:build",
        ].join("\n"),
      ),
    )
    expect(plan.jobs[0]?.steps).toEqual([])
    expect(plan.jobs[0]?.skipped[0]?.reason).toContain("pull_request")
    expect(plan.jobs[1]?.steps.map((s) => s.run)).toEqual(["bun run docs:build"])
  })
  test("expands strategy.matrix and substitutes matrix expressions", () => {
    const plan = planFromWorkflow(
      wf(
        [
          "  test:",
          "    name: Test (${{ matrix.shard }}/2)",
          "    runs-on: ubuntu-latest",
          "    strategy:",
          "      fail-fast: false",
          "      matrix:",
          "        shard: [1, 2]",
          "    steps:",
          "      - name: Run shard ${{ matrix.shard }}",
          "        run: bun run scripts/test-shard.ts --shard ${{ matrix.shard }}/2",
          "        env:",
          "          SHARD: ${{ matrix.shard }}",
        ].join("\n"),
      ),
    )
    expect(plan.jobs.map((j) => ({ id: j.id, matrixOf: j.matrixOf, name: j.name }))).toEqual([
      { id: "test[1]", matrixOf: "test", name: "Test (1/2)" },
      { id: "test[2]", matrixOf: "test", name: "Test (2/2)" },
    ])
    expect(plan.jobs[0]?.steps).toEqual([
      { job: "test[1]", name: "Run shard 1", run: "bun run scripts/test-shard.ts --shard 1/2", env: { SHARD: "1" } },
    ])
    expect(plan.jobs[1]?.steps).toEqual([
      { job: "test[2]", name: "Run shard 2", run: "bun run scripts/test-shard.ts --shard 2/2", env: { SHARD: "2" } },
    ])
  })
  test("rejects unsupported strategy.matrix constructs and unknown matrix keys", () => {
    expect(() =>
      planFromWorkflow(wf("  a:\n    strategy:\n      matrix:\n        shard: [1]\n        include:\n          - shard: 2\n    steps:\n      - run: echo ok")),
    ).toThrow(/strategy\.matrix\.include/)
    expect(() =>
      planFromWorkflow(wf("  a:\n    strategy:\n      matrix:\n        shard: [1]\n    steps:\n      - run: echo ${{ matrix.nope }}")),
    ).toThrow(/GitHub expression/)
  })
})

describe("orderJobs / selectSteps", () => {
  const plan = planFromWorkflow(
    wf(
      [
        job("build", "      - run: bun install --frozen-lockfile\n      - run: bun run build\n      - run: bun run typecheck"),
        job("docs", "      - run: bun install --frozen-lockfile\n      - run: bun run docs:check"),
        job("test", "      - run: bun install --frozen-lockfile\n      - run: bun run build\n      - run: bun run repo check --all\n      - run: bun test"),
      ].join("\n"),
    ),
  )
  const runs = (items: ReturnType<typeof selectSteps>): string[] => items.map((i) => ("step" in i ? i.step.run : `skip:${i.skip.name}`))
  test("jobs without a root build run first, so a missing build is not hidden", () => {
    expect(orderJobs(plan.jobs).map((j) => j.id)).toEqual(["docs", "build", "test"])
  })
  test("full and --only", () => {
    expect(runs(selectSteps(plan, { kind: "full", only: "docs" }))).toEqual(["bun install --frozen-lockfile", "bun run docs:check"])
    expect(() => selectSteps(plan, { kind: "full", only: "nope" })).toThrow(/no job nope/)
  })
  test("--fast keeps install, build, typecheck, check --all and tests of changed chunks", () => {
    expect(runs(selectSteps(plan, { kind: "fast", testDirs: ["tools/repo"] }))).toEqual([
      "bun install --frozen-lockfile",
      "bun run build",
      "bun run typecheck",
      "bun run repo check --all",
      "bun test ./tools/repo",
    ])
    expect(runs(selectSteps(plan, { kind: "fast", testDirs: [] })).at(-1)).toBe("skip:bun test")
  })
  test("--run is install plus the command", () => {
    const items = selectSteps(plan, { kind: "run", command: "bun test a.test.ts" })
    expect(runs(items)).toEqual(["bun install --frozen-lockfile", "bun test a.test.ts"])
    expect(items.map((i) => ("step" in i ? (i.step as CiStep).job : ""))).toEqual(["run", "run"])
  })
  test("changedChunks maps paths to their suite chunk", () => {
    expect(changedChunks(["tools/repo/src/a.ts", "AGENTS.md", "packages/core/x.ts"], ["packages/core", "packages/core-x", "tools/repo"])).toEqual([
      "packages/core",
      "tools/repo",
    ])
  })
})

describe("ciEnv", () => {
  test("drops keys and session vars, sets CI, temp HOME and an unreachable Ollama", () => {
    const env = ciEnv(
      { PATH: "/bin", HOME: "/home/u", ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GITHUB_TOKEN: "t", CLAUDECODE: "1", OLLAMA_HOST: "http://localhost:11434" },
      { home: "/x/home", tmp: "/x/tmp", github: "/x/gh" },
    )
    expect(env.PATH).toBe("/bin")
    expect(env.HOME).toBe("/x/home")
    expect(env.TMPDIR).toBe("/x/tmp")
    expect(env.RUNNER_TEMP).toBe("/x/tmp")
    expect(env.CI).toBe("true")
    expect(env.OLLAMA_HOST).toBe(UNREACHABLE_OLLAMA)
    expect(env.BUN_INSTALL_CACHE_DIR).toBe("/home/u/.bun/install/cache")
    expect(Object.keys(env).filter((k) => /API_KEY|TOKEN|CLAUDE/.test(k))).toEqual([])
  })
})

describe("ci.yml North Star Test Gate step", () => {
  // A log left in the checkout trips placement.test.ts in the same run (run 53225346546).
  test("keeps its stderr log out of the repo root, removes it, and still reports a failing gate", () => {
    const plan = planFromWorkflow(readFileSync(join(REPO, WORKFLOW), "utf8"))
    const step = plan.jobs.flatMap((j) => j.steps).find((s) => s.name.startsWith("North Star Test Gate"))
    expect(step).toBeDefined()
    const dir = mkdtempSync(join(tmpdir(), "repo-gate-step-"))
    try {
      const [bin, checkout, runnerTemp] = ["bin", "checkout", "runner-temp"].map((d) => {
        mkdirSync(join(dir, d))
        return join(dir, d)
      }) as [string, string, string]
      // Stub gate: records what the checkout and RUNNER_TEMP hold while it runs.
      writeFileSync(
        join(bin, "bun"),
        '#!/bin/sh\necho gate-out\necho "gate-err W-123" >&2\nsleep 0.2\nls "$PWD" > "$SEEN/seen-checkout"\nls "$RUNNER_TEMP" > "$SEEN/seen-temp"\nexit "$STUB_EXIT"\n',
        { mode: 0o755 },
      )
      for (const exit of [1, 0]) {
        const summary = join(dir, `summary-${exit}.md`)
        const r = spawnSync("bash", ["-e", "-c", step?.run ?? "false"], {
          cwd: checkout,
          encoding: "utf8",
          env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runnerTemp, GITHUB_STEP_SUMMARY: summary, SEEN: dir, STUB_EXIT: String(exit) },
        })
        expect(r.status).toBe(exit)
        expect(r.stdout).toBe("gate-out\n")
        expect(r.stderr).toContain("gate-err W-123")
        expect(readFileSync(join(dir, "seen-checkout"), "utf8")).toBe("")
        expect(readFileSync(join(dir, "seen-temp"), "utf8")).toContain("gate-stderr")
        expect(readdirSync(checkout)).toEqual([])
        expect(readdirSync(runnerTemp)).toEqual([])
        expect(existsSync(summary)).toBe(exit === 1)
        if (exit === 1) expect(readFileSync(summary, "utf8")).toContain("gate-err W-123")
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("repo ci CLI", () => {
  test("--dry-run prints the mapped plan without cloning", async () => {
    const c = capture()
    expect(await main(["ci", "--dry-run"], c.s)).toBe(0)
    expect(c.out()).toMatch(/test(?:\[1\])? · (?:bun test|bun run scripts\/test-shard\.ts --shard 1\/5)/)
    expect(c.out()).toContain("skipped (pull_request only")
  })
  test("bad usage exits 2", async () => {
    for (const a of [["ci", "--only", "nope", "--dry-run"], ["ci", "--fast", "--only", "test"], ["ci", "--rev", "no-such-rev-x"], ["ci", "stray"]]) {
      const c = capture()
      expect(await main(a, c.s)).toBe(2)
      expect(c.err()).toContain("next: ")
    }
  })
})

describe("withoutRepoPinningGitEnv", () => {
  test("drops the variables a worktree pre-push hook exports, keeps the rest", () => {
    const out = withoutRepoPinningGitEnv({ GIT_DIR: "/r/.git/worktrees/w", GIT_WORK_TREE: "/w", GIT_INDEX_FILE: "/i", PATH: "/bin", GIT_AUTHOR_NAME: "a" })
    expect(out).toEqual({ PATH: "/bin", GIT_AUTHOR_NAME: "a" })
  })
})
