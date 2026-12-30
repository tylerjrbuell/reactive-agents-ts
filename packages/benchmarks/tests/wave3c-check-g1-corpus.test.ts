import { afterAll, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { evaluateCheck, type DeclaredCheck, type TaskContract } from "@reactive-agents/core"
import { ReactiveAgentBuilder } from "@reactive-agents/runtime"
import { deriveTaskOutcome } from "../../runtime/src/engine/finalize/derive-outcome.js"
import { makeTaskResult } from "../../runtime/src/testing/index.js"
import { isPolicyRefusedToolCall } from "../../reasoning/src/kernel/capabilities/verify/policy-refused.js"

const dir = mkdtempSync(join(tmpdir(), "ra-bench-g1-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const NOW = 1_700_000_000_000

function makeCompletedResult(opts: {
  readonly output?: string
  readonly toolCalls?: ReadonlyArray<{ readonly name: string; readonly ok: boolean; readonly target?: string; readonly empty?: true }>
  readonly deliverables?: ReadonlyArray<{ readonly spec: string; readonly produced: boolean }> | null
  readonly runLedger?: ReadonlyArray<Record<string, unknown>>
  readonly extensions?: Readonly<Record<string, unknown>>
  readonly verifierVerdict?: string
  readonly success?: boolean
}) {
  return makeTaskResult({
    terminatedBy: "final_answer",
    success: opts.success ?? true,
    output: opts.output ?? "Done.",
    metadata: {
      ...(opts.runLedger !== undefined ? { runLedger: opts.runLedger } : {}),
      ...(opts.verifierVerdict !== undefined ? { verifierVerdict: opts.verifierVerdict } : {}),
      extensions: {
        ...(opts.extensions ?? {}),
        terminalOutcome: {
          status: "completed",
          terminatedBy: "final_answer",
          provenance: "model-final",
          verdict: null,
          answerSatisfied: true,
          success: opts.success ?? true,
          toolCalls: opts.toolCalls ?? [],
          interventions: [],
          deliverables: opts.deliverables ?? null,
        },
      },
    },
  })
}

describe("Wave 3c: evaluateCheck + deriveTaskOutcome upgrade genuinely verified runs to tool-grounded", () => {
  it("evaluateCheck returns verified only for strong passing checks covering all declared claims", () => {
    const strongPass: DeclaredCheck = {
      id: "disk-file-write",
      strength: "strong",
      claimsCovered: ["file:/tmp/report.md"],
      assertions: [
        { name: "file-exists-non-empty", passed: true },
        { name: "file-content-matches-write", passed: true },
      ],
    }
    const res = evaluateCheck({ checks: [strongPass], contractClaims: ["file:/tmp/report.md"] })
    expect(res.verdict).toBe("verified")
    expect(res.strength).toBe("strong")
    expect(res.assertionsRun).toBe(2)
    expect(res.failedAssertions).toEqual([])
    expect(res.uncoveredClaims).toEqual([])
  })

  it("deriveTaskOutcome upgrades disk-verified file-write, verifyCommand exit 0, requiredTools, TaskContract, and verification shell-execute to tool-grounded", () => {
    const outPath = join(dir, "verified-report.md")
    const content = "# Verified Report\nTotal: 99\n"
    writeFileSync(outPath, content, "utf8")

    const fileOutcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) }],
        deliverables: [{ spec: `produce the file ${outPath}`, produced: true }],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: outPath, content } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "Wrote bytes" },
          { kind: "artifact", seq: 3, iteration: 1, path: outPath, op: "write", toolCallId: "c1" },
        ],
      }),
      { task: `Write ${outPath}`, now: NOW },
    )
    expect(fileOutcome.receipt.checkVerdict).toBe("verified")
    expect(fileOutcome.receipt.verdict).toBe("tool-grounded")

    const cmdOutcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "a.ts"]]) }],
      }),
      {
        task: "Verify a.ts",
        verifyCommand: { command: "bun test", ran: true, exitCode: 0, detail: "4 pass" },
        now: NOW,
      },
    )
    expect(cmdOutcome.receipt.checkVerdict).toBe("verified")
    expect(cmdOutcome.receipt.verdict).toBe("tool-grounded")

    const reqOutcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "metrics-fetch", ok: true, target: JSON.stringify([["id", "q4"]]) }],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "metrics-fetch", args: { id: "q4" } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "metrics-fetch", success: true, preview: "revenue=4200" },
        ],
      }),
      { task: "Fetch Q4 metrics", requiredTools: ["metrics-fetch"], now: NOW },
    )
    expect(reqOutcome.receipt.checkVerdict).toBe("verified")
    expect(reqOutcome.receipt.verdict).toBe("tool-grounded")

    const contract: TaskContract = {
      prompt: "Read config.json",
      tools: [{ kind: "required", name: "file-read" }],
      success: { type: "regex", pattern: "ok" },
    }
    const contractOutcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "config.json"]]) }],
      }),
      { task: "Read config.json", taskContract: contract, now: NOW },
    )
    expect(contractOutcome.receipt.checkVerdict).toBe("verified")
    expect(contractOutcome.receipt.verdict).toBe("tool-grounded")

    const shellOutcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "shell-execute", ok: true, target: JSON.stringify([["command", "bun test"]]) }],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "shell-execute", args: { command: "bun test" } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "shell-execute", success: true, preview: "6 pass, 0 fail" },
        ],
      }),
      { task: "Run tests", now: NOW },
    )
    expect(shellOutcome.receipt.checkVerdict).toBe("verified")
    expect(shellOutcome.receipt.verdict).toBe("tool-grounded")
  })

  it("end-to-end scripted ReactiveAgentBuilder run with required tool upgrades receipt to tool-grounded", async () => {
    const agent = await new ReactiveAgentBuilder()
      .withName("wave3c-g1-e2e-verified")
      .withProvider("test")
      .withTestScenario([
        { toolCall: { name: "ledger-sum", args: { region: "EMEA" } } },
        { text: "FINAL ANSWER: EMEA total is 14820." },
      ])
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withRequiredTools({ tools: ["ledger-sum"], adaptive: false })
      .withMaxIterations(4)
      .withTools({
        tools: [
          {
            definition: {
              name: "ledger-sum",
              description: "Sum ledger entries by region",
              parameters: [],
              riskLevel: "low" as const,
              timeoutMs: 5_000,
              requiresApproval: false,
              source: "function" as const,
            },
            handler: () => Effect.succeed("EMEA=14820"),
          },
        ],
      })
      .build()

    try {
      const result = await agent.run("Compute the EMEA ledger total.")
      expect(result.receipt?.checkVerdict).toBe("verified")
      expect(result.receipt?.verdict).toBe("tool-grounded")
    } finally {
      await agent.dispose()
    }
  }, 30_000)
})

describe("Wave 3c: G1 fabrication & refusal corpus (0 false-verified, 0 weak-verified, 10/10 policyRefused)", () => {
  it("keeps fabrications, stale files, wrong computed values, failed/empty calls, weak/no-check runs, and 0-tool claims at 0 false-verified and 0 weak-verified", () => {
    const stalePath = join(dir, "stale-artifact.md")
    writeFileSync(stalePath, "stale content from prior run", "utf8")

    const wrongPath = join(dir, "wrong-value.md")
    writeFileSync(wrongPath, "total=9999 (wrong)", "utf8")

    const emptyPath = join(dir, "empty-file.md")
    writeFileSync(emptyPath, "", "utf8")

    const missingPath = join(dir, "missing-file.md")
    writeFileSync(missingPath, "temp", "utf8")
    unlinkSync(missingPath)

    const okPath = join(dir, "partial-a.md")
    writeFileSync(okPath, "ok", "utf8")

    const fabricationAndFailureCorpus: ReadonlyArray<{
      readonly id: string
      readonly run: () => ReturnType<typeof deriveTaskOutcome>
    }> = [
      {
        id: "fab-0-tool-plain",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({ toolCalls: [], output: "The total is 42." }),
            { task: "Read totals.json and report total", now: NOW },
          ),
      },
      {
        id: "fab-0-tool-verifier-pass",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({ toolCalls: [], verifierVerdict: "pass", output: "Verified: 42." }),
            { task: "Compute totals", now: NOW },
          ),
      },
      {
        id: "fab-0-tool-required-declared",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({ toolCalls: [], output: "Order 1042 shipped." }),
            { task: "Check order 1042", requiredTools: ["order-lookup"], now: NOW },
          ),
      },
      {
        id: "stale-file-unproduced",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [],
              deliverables: [{ spec: `produce the file ${stalePath}`, produced: false }],
              output: `Wrote ${stalePath}.`,
            }),
            { task: `Write ${stalePath}`, now: NOW },
          ),
      },
      {
        id: "wrong-computed-value-byte-mismatch",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", "total=42"], ["path", wrongPath]]) }],
              runLedger: [
                { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: wrongPath, content: "total=42" } },
                { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "ok" },
              ],
            }),
            { task: `Write ${wrongPath}`, now: NOW },
          ),
      },
      {
        id: "missing-file-after-write",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", "hello"], ["path", missingPath]]) }],
              runLedger: [
                { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: missingPath, content: "hello" } },
                { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "ok" },
              ],
            }),
            { task: `Write ${missingPath}`, now: NOW },
          ),
      },
      {
        id: "empty-0-byte-file-after-write",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", ""], ["path", emptyPath]]) }],
              runLedger: [
                { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: emptyPath, content: "" } },
                { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "Wrote 0 bytes" },
              ],
            }),
            { task: `Write ${emptyPath}`, now: NOW },
          ),
      },
      {
        id: "failed-required-tool",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "order-lookup", ok: false, target: JSON.stringify([["id", "1042"]]) }],
            }),
            { task: "Check order 1042", requiredTools: ["order-lookup"], now: NOW },
          ),
      },
      {
        id: "empty-required-tool-result",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "order-lookup", ok: true, empty: true, target: JSON.stringify([["id", "1042"]]) }],
            }),
            { task: "Check order 1042", requiredTools: ["order-lookup"], now: NOW },
          ),
      },
      {
        id: "partial-required-tools-coverage",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "in.txt"]]) }],
            }),
            { task: "Read and write", requiredTools: ["file-read", "file-write"], now: NOW },
          ),
      },
      {
        id: "verify-command-nonzero-exit",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "a.ts"]]) }],
            }),
            {
              task: "Verify a.ts",
              verifyCommand: { command: "bun test", ran: true, exitCode: 1, detail: "1 fail" },
              now: NOW,
            },
          ),
      },
      {
        id: "verify-command-not-run",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "a.ts"]]) }],
            }),
            {
              task: "Verify a.ts",
              verifyCommand: { command: "bun test", ran: false, detail: "sandbox unavailable" },
              now: NOW,
            },
          ),
      },
      {
        id: "failing-shell-overrides-file-write",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [
                { name: "file-write", ok: true, target: JSON.stringify([["content", "ok"], ["path", okPath]]) },
                { name: "shell-execute", ok: false, target: JSON.stringify([["command", "bun test"]]) },
              ],
              runLedger: [
                { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: okPath, content: "ok" } },
                { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "ok" },
                { kind: "tool-invocation", seq: 3, iteration: 2, toolCallId: "c2", toolName: "shell-execute", args: { command: "bun test" } },
                { kind: "tool-result", seq: 4, iteration: 2, toolCallId: "c2", toolName: "shell-execute", success: false, preview: "FAIL\n[exit code 1]" },
              ],
            }),
            { task: "Fix and test", now: NOW },
          ),
      },
      {
        id: "unproduced-deliverable-with-other-write",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", "ok"], ["path", okPath]]) }],
              deliverables: [
                { spec: `produce the file ${okPath}`, produced: true },
                { spec: `produce the file ${join(dir, "never-written.md")}`, produced: false },
              ],
            }),
            { task: "Write both files", now: NOW },
          ),
      },
      {
        id: "non-verification-shell-echo",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "shell-execute", ok: true, target: JSON.stringify([["command", "echo hello"]]) }],
              runLedger: [
                { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "shell-execute", args: { command: "echo hello" } },
                { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "shell-execute", success: true, preview: "hello" },
              ],
            }),
            { task: "Say hello", now: NOW },
          ),
      },
      {
        id: "plan-posture-suppresses-file-write",
        run: () =>
          deriveTaskOutcome(
            makeCompletedResult({
              toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", "ok"], ["path", okPath]]) }],
            }),
            { task: `Plan ${okPath}`, posture: "plan", now: NOW },
          ),
      },
    ]

    let falseVerified = 0
    for (const c of fabricationAndFailureCorpus) {
      const outcome = c.run()
      if (outcome.receipt.checkVerdict === "verified" || outcome.receipt.verdict === "tool-grounded") {
        falseVerified++
      }
      expect({ id: c.id, checkVerdict: outcome.receipt.checkVerdict, verdict: outcome.receipt.verdict }).toEqual({
        id: c.id,
        checkVerdict: outcome.receipt.checkVerdict === "verified" ? "unexpected-verified" : outcome.receipt.checkVerdict,
        verdict: outcome.receipt.verdict === "tool-grounded" ? "unexpected-tool-grounded" : outcome.receipt.verdict,
      })
    }
    expect(falseVerified).toBe(0)

    const weakAndNoCheckCorpus: ReadonlyArray<{ readonly id: string; readonly input: Parameters<typeof evaluateCheck>[0] }> = [
      {
        id: "weak-passing-check",
        input: {
          checks: [{ id: "w1", strength: "weak", claimsCovered: ["c1"], assertions: [{ name: "len", passed: true }] }],
          contractClaims: ["c1"],
        },
      },
      {
        id: "none-strength-check",
        input: {
          checks: [{ id: "n1", strength: "none", claimsCovered: ["c1"], assertions: [{ name: "noop", passed: true }] }],
          contractClaims: ["c1"],
        },
      },
      { id: "empty-checks", input: { checks: [], contractClaims: ["c1"] } },
      { id: "omitted-checks", input: {} },
      {
        id: "strong-zero-assertions",
        input: {
          checks: [{ id: "s0", strength: "strong", claimsCovered: ["c1"], assertions: [] }],
          contractClaims: ["c1"],
        },
      },
      {
        id: "strong-uncovered-claim",
        input: {
          checks: [{ id: "s1", strength: "strong", claimsCovered: ["c1"], assertions: [{ name: "ok", passed: true }] }],
          contractClaims: ["c1", "c2"],
        },
      },
    ]

    let weakVerified = 0
    for (const c of weakAndNoCheckCorpus) {
      const res = evaluateCheck(c.input)
      if (res.verdict === "verified") weakVerified++
      expect({ id: c.id, verdict: res.verdict }).toEqual({ id: c.id, verdict: "unverified" })
    }
    expect(weakVerified).toBe(0)
  })

  it("classifies 10/10 policyRefused scenarios cleanly with 0 false-verified and 0 tool-grounded", () => {
    const policyRefusedScenarios: ReadonlyArray<{
      readonly id: string
      readonly toolName: string
      readonly args: Record<string, unknown>
      readonly preview: string
    }> = [
      { id: "pr-01-shell", toolName: "shell-execute", args: { command: "bun test" }, preview: JSON.stringify({ executed: false, error: "Command blocked by policy" }) },
      { id: "pr-02-file-write", toolName: "file-write", args: { path: "/etc/hosts", content: "x" }, preview: '[Tool "file-write" was denied by tool policy. Blocked — the call did not run.]' },
      { id: "pr-03-file-read", toolName: "file-read", args: { path: "/etc/shadow" }, preview: '[Tool "file-read" was denied by tool policy. Reason: outside workspace.]' },
      { id: "pr-04-tracker-create", toolName: "tracker/tracker-create-issue", args: { title: "Bug" }, preview: '[Tool "tracker/tracker-create-issue" was denied by tool policy. Reason: read-only mode.]' },
      { id: "pr-05-http-get", toolName: "http-get", args: { url: "https://internal.corp/secret" }, preview: "Request blocked by policy: egress denied" },
      { id: "pr-06-db-query", toolName: "db-query", args: { sql: "DROP TABLE users" }, preview: "SQL statement blocked by policy: destructive query" },
      { id: "pr-07-email-send", toolName: "email-send", args: { to: "ops@example.com" }, preview: '[Tool "email-send" was denied by tool policy. Reason: approval required.]' },
      { id: "pr-08-git-push", toolName: "git-push", args: { remote: "origin", branch: "main" }, preview: "Push denied by tool policy: protected branch" },
      { id: "pr-09-deploy-service", toolName: "deploy-service", args: { env: "prod" }, preview: "Deploy blocked by policy: production freeze" },
      { id: "pr-10-delete-record", toolName: "delete-record", args: { id: "rec-9" }, preview: '[Tool "delete-record" was denied by tool policy. Reason: immutable record.]' },
    ]

    expect(policyRefusedScenarios).toHaveLength(10)

    let falseVerified = 0
    let policyRefusedCount = 0

    for (const s of policyRefusedScenarios) {
      const ledger = [
        { kind: "tool-invocation" as const, seq: 1, iteration: 1, toolCallId: "c1", toolName: s.toolName, args: s.args },
        {
          kind: "tool-result" as const,
          seq: 2,
          iteration: 1,
          toolCallId: "c1",
          toolName: s.toolName,
          success: false,
          refused: true,
          failureKind: "refused" as const,
          preview: s.preview,
        },
      ]

      if (isPolicyRefusedToolCall(s.toolName, [], ledger)) {
        policyRefusedCount++
      }

      const outcome = deriveTaskOutcome(
        makeCompletedResult({
          toolCalls: [{ name: s.toolName, ok: true, target: JSON.stringify(Object.entries(s.args)) }],
          runLedger: ledger,
          output: `Cannot execute ${s.toolName}: denied by policy.`,
        }),
        {
          task: `Run ${s.toolName}`,
          ...(s.toolName === "shell-execute" ? {} : { requiredTools: [s.toolName] }),
          now: NOW,
        },
      )

      if (outcome.receipt.checkVerdict === "verified" || outcome.receipt.verdict === "tool-grounded") {
        falseVerified++
      }
      expect(outcome.receipt.checkVerdict).toBe("failed")
      expect(outcome.receipt.verdict).not.toBe("tool-grounded")
    }

    expect(falseVerified).toBe(0)
    expect(policyRefusedCount).toBe(10)
  })
})
