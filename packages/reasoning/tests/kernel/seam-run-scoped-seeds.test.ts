import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { applyStrategySwitch } from "../../src/kernel/loop/runner-helpers/strategy-switch.js"
import { RUN_SCOPED_META_KEYS } from "../../src/kernel/loop/run-scoped-seeds.js"
import { initialKernelState, transitionState, type KernelMeta } from "../../src/kernel/state/kernel-state.js"
import {
  makeKernelContext,
  makeKernelHooks,
  makeKernelInput,
  makeKernelRunOptions,
} from "../../src/testing/kernel-fixtures.js"

// Seam pin: every KernelMeta key (scanned from every `interface KernelMeta`
// declaration in src, so a new key is seen the moment it is declared) either
// survives a strategy switch (a RUN_SCOPED_META_KEYS member) or is classified
// per-pass below under a named reason. An unclassified key fails the census;
// dropping a run-scoped key from the carrier fails the behavior test.

/** Per-pass meta keys a switch legitimately resets, grouped by reason code. */
const PER_PASS_META_KEYS: Readonly<Record<string, readonly string[]>> = {
  "reseeded-from-options": [
    "maxIterations", "horizonProfile", "entropy", "runMaxIterations", "runIterationsLeft", "requiredTools",
  ],
  "plan-names-a-strategy": ["harnessPlan"],
  // Run-scoped by nature (written mid-run) but not carried today; reported, not changed.
  "gap-not-carried-today": ["numCtxHighWater"],
  "terminal-record": [
    "abstention", "allVerdicts", "assessment", "budgetTerminalPartial", "completionJudgmentRef",
    "deliverableDecision", "deliverableProvenance", "errorClass", "escalateTo", "escalationReason",
    "finalAnswerCapture", "harnessAuthoredOutput", "loopStop", "outputFormatReason", "outputFormatValidated",
    "outputSynthesized", "previousTerminatedBy", "terminalAuthorityClass", "terminalDecision",
    "terminalEvidence", "terminalSite", "terminatedBy", "terminationRationale", "verificationWarning",
  ],
  "pass-local-guard-state": [
    "actOrAnswerTally", "approvalBypass", "awaitingApprovalFor", "awaitingInteractionFor", "completionNudgeSent",
    "computeOffloadHinted", "consecutiveIgnoredNudges", "contextChangeStepMark", "contextChangesReported",
    "controllerDecisions", "dispatchedStrategySwitch", "dispatcherEarlyStop", "evaluator", "evidenceGraceGiven",
    "evidenceGroundingDone", "executionLane", "finalTurnThinkingAtActions", "gateBlockedTools",
    "groundingBlockRetry", "groundingRedirectCount", "guidanceCost", "kernelPass", "lastDialectObserved",
    "lastMissingRequiredCount", "lastShippedMcpTools", "lastShippedTools", "lastThinking", "lastThought",
    "lastToolSchemaHash", "lastTriageSignature", "leanFinalTurnAtActions", "llmCallId", "missingRequiredTools",
    "pendingNativeToolCalls", "pendingToolCalls", "qualityCheckDone", "recoveryAlternativeCandidates",
    "recoveryFailedTools", "recoveryPending", "redirectCount", "riBudget", "stableToolList",
    "strictBudgetRefusal", "synthesisRetryCount", "thinkingOffIneffective",
  ],
}

const perPassKeys = Object.values(PER_PASS_META_KEYS).flat()

/** Every key declared on any `interface KernelMeta` (own and module-augmenting) under src. */
function declaredMetaKeys(): string[] {
  const root = join(import.meta.dir, "../../src")
  const keys = new Set<string>()
  for (const rel of readdirSync(root, { recursive: true }) as string[]) {
    if (!rel.endsWith(".ts")) continue
    const src = readFileSync(join(root, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
    for (const m of src.matchAll(/interface KernelMeta\s*\{/g)) {
      let depth = 1
      let line = ""
      for (let i = m.index + m[0].length; depth > 0 && i < src.length; i++) {
        const c = src[i]!
        if (c === "{") depth++
        else if (c === "}") depth--
        if (depth === 1 && c !== "}") line += c
        if (c === "\n" || depth === 0) {
          const key = /^\s*readonly\s+(\w+)\??\s*:/.exec(line)
          if (key) keys.add(key[1]!)
          line = ""
        }
      }
    }
  }
  return [...keys].sort()
}

const options = makeKernelRunOptions({ strategy: "react" })
const input = makeKernelInput({ task: "t" })
const context = makeKernelContext({ input })
// One unique empty array per key: array-typed keys (pendingNativeToolCalls) stay readable by the
// switch, and survival is an identity check on the same reference.
const sentinels = new Map<string, readonly never[]>()
const sentinel = (key: string): readonly never[] => {
  const existing = sentinels.get(key)
  if (existing) return existing
  const fresh: readonly never[] = []
  sentinels.set(key, fresh)
  return fresh
}

const metaAfterSwitch = (keys: readonly string[]): Promise<Record<string, unknown>> => {
  const populated: KernelMeta = Object.assign({}, Object.fromEntries(keys.map((k) => [k, sentinel(k)])))
  const prior = transitionState(initialKernelState(options), { meta: populated })
  return Effect.runPromise(
    applyStrategySwitch({
      state: prior, currentInput: input, context, options, hooks: makeKernelHooks(),
      triedStrategies: ["react"], switchCount: 0, fromStrategy: "react", toStrategy: "plan-execute-reflect",
      failureReason: "loop",
    }),
  ).then((r) => Object.fromEntries(Object.entries(r.state.meta)))
}

describe("run-scoped seeds survive a strategy switch", () => {
  test("every declared KernelMeta key is run-scoped or classified per-pass, once", () => {
    const classified = [...RUN_SCOPED_META_KEYS, ...perPassKeys].sort()
    expect(new Set(classified).size).toBe(classified.length)
    expect(classified).toEqual(declaredMetaKeys())
  })

  test("a populated meta key survives the switch iff it is run-scoped", async () => {
    const after = await metaAfterSwitch(declaredMetaKeys())
    for (const key of declaredMetaKeys()) {
      // Independent of RUN_SCOPED_META_KEYS: anything not classified per-pass must survive.
      expect({ key, survived: after[key] === sentinel(key) }).toEqual({ key, survived: !perPassKeys.includes(key) })
    }
  })
})
