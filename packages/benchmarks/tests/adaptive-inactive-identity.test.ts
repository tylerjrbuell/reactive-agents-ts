// Run: bun run repo test packages/benchmarks/tests/adaptive-inactive-identity.test.ts
//
// An adaptive harness mechanism whose predicate never fires must leave the run
// byte-identical to the mechanism being off. The adaptive lift gate
// (`src/gate/adaptive.ts`) relies on that: a tier where the mechanism never
// activates is judged only on equivalence (decision 2026-12-02,
// wiki/Decisions/2026-12-02-adaptive-default-on.md). This test pins it for the
// four adaptive mechanisms: act-or-answer "adaptive", finalTurnThinking,
// inputPrefetch and recallFromStart, one at a time and all four together.
//
// How (zero tokens, no live model): each arm is a REAL bench cell
// (`dispatch`, the H3 default arm config) whose LLMService is swapped through
// the fork-replay build seam (`BuildHooks.configure` -> `.withReplayLLM`) for a
// request-recording scripted policy (`src/sim/policy-model.ts`). The policy
// reads each request, so both arms get the same model behavior. Every request
// the run sends is serialized canonically; the only fields dropped are the
// per-run ULIDs (`taskId`, `traceContext.callId`). The mechanism is switched on
// with the public `.withHarness(...)` wither. Final-turn thinking and input
// prefetch are on by default (adaptive gate 2026-12-02), so the off arm sets
// their off switches explicitly (`MECHANISMS_OFF`) and every on arm spreads
// over that base: each arm differs from off by exactly the mechanism(s) under
// test, whatever the shipped defaults are. Activity comes from the cell's
// trace through `mechanismActivity`, the instrument the gate itself reads.
//
// Each mechanism also has an ACTIVE control: a cell where its predicate fires.
// There the activation must appear in the trace and the request stream must
// differ from the off arm (except `recallFromStart`, whose Turn-0 recall offer
// is now default-on for KV-cache prefix stability in HIL R2, so both arms
// carry `recall` on Turn 0 while explicit enablement still records the guard).
// That proves the comparison can see the mechanism at all, so a leak into
// inactive runs turns the inactive assertion red. An A/A check (off vs off)
// guards the serialization against run-to-run noise.
//
// Models: `qwen3:4b` on the `ollama` provider (thinking-capable, shipped
// calibration `observationHandling: "uses-recall"`), so the capability gates of
// final-turn thinking and recall-from-start are OPEN; and the scripted `test`
// provider, where they are closed. The Ollama build-time checks hit a loopback
// stub (same pattern as seeded-runs-wire.test.ts); no request reaches Ollama
// because the LLMService is replaced.
import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, readdirSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { messageContentToString } from "@reactive-agents/llm-provider"
import type { HarnessConfig } from "@reactive-agents/reasoning"
import { loadTrace, mechanismActivity } from "@reactive-agents/trace"
import { dispatch, writeFixtures } from "../src/run-internal.js"
import { policyLLMLayer, type PolicyModel } from "../src/sim/policy-model.js"
import { H3_VARIANT } from "../src/h3/run-h3.js"
import type { BenchmarkTask, ModelVariant } from "../src/types.js"

const stub = createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0]
  const body =
    path === "/api/tags" ? { models: [] }
    : path === "/api/show" ? { template: "default", capabilities: ["completion", "tools", "thinking"], model_info: {} }
    : undefined
  res.writeHead(body ? 200 : 404, { "content-type": "application/json" })
  res.end(JSON.stringify(body ?? { error: "not found" }))
})
await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve))
const prevOllamaEndpoint = process.env.OLLAMA_ENDPOINT
process.env.OLLAMA_ENDPOINT = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`

// The work dir sits under the cwd like a real bench cell (`.bench-run-<pid>-*`,
// swept if leaked): the file tools' root is the cwd, and the task text names
// absolute fixture paths in this dir, so both arms must use the same path.
const WORK = join(process.cwd(), `.bench-run-${process.pid}-inactive-identity`)

afterAll(() => {
  if (prevOllamaEndpoint === undefined) delete process.env.OLLAMA_ENDPOINT
  else process.env.OLLAMA_ENDPOINT = prevOllamaEndpoint
  stub.close()
  rmSync(WORK, { recursive: true, force: true })
})

/** Per-run ids: the only request fields that legitimately differ between two runs. */
const VOLATILE_KEYS: ReadonlySet<string> = new Set(["taskId", "callId"])

/** Key-sorted JSON of a request, without {@link VOLATILE_KEYS}. */
const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>
    const keys = Object.keys(o).filter((k) => o[k] !== undefined && !VOLATILE_KEYS.has(k)).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`
  }
  return JSON.stringify(v) ?? "null"
}

const QWEN: ModelVariant = { id: "qwen3:4b", provider: "ollama", model: "qwen3:4b", contextTier: "local" }
const SCRIPTED: ModelVariant = { id: "scripted", provider: "test", model: "test", contextTier: "local" }

const SECRET = "4711"

/** Names an input file that exists: input prefetch's predicate can hold. */
const READ_TASK: BenchmarkTask = {
  id: "inactive-identity-read",
  tier: "real-world",
  name: "read one value",
  domain: "execution",
  strategy: "react",
  prompt: "data.txt in your working directory holds one number. Reply with that number.",
  requiresTools: true,
  tools: [{ kind: "required", name: "file-read" }],
  maxIterations: 6,
  fixtures: [{ path: "data.txt", content: SECRET }],
  successCriteria: { type: "regex", pattern: SECRET },
}

/** Names no input and owes no tool work. */
const PLAIN_TASK: BenchmarkTask = {
  id: "inactive-identity-plain",
  tier: "real-world",
  name: "plain answer",
  domain: "execution",
  strategy: "react",
  prompt: "Reply with the single word: ready.",
  maxIterations: 4,
  successCriteria: { type: "regex", pattern: "ready" },
}

const seen = (messages: ReadonlyArray<{ readonly content: Parameters<typeof messageContentToString>[0] }>): string =>
  messages.map((m) => messageContentToString(m.content)).join("\n")

/** Reads data.txt (unique call id per turn), then answers with its value. */
const readThenAnswer: PolicyModel = (req, ctx) =>
  seen(req.messages).includes(SECRET)
    ? { text: `The number is ${SECRET}.` }
    : { toolCall: { name: "file-read", args: { path: join(WORK, "data.txt") }, id: `tc-${ctx.agentTurn}` } }

/** One no-call turn first (an observed stall), then {@link readThenAnswer}. */
const stallFirst: PolicyModel = (req, ctx) =>
  ctx.agentTurn === 0 ? { text: "I will look at data.txt and then reply." } : readThenAnswer(req, ctx)

const answerReady: PolicyModel = () => ({ text: "ready" })

interface Arm {
  readonly requests: readonly string[]
  readonly activity: ReadonlySet<string>
  readonly status: string
}

/**
 * The off arm: every default-on adaptive mechanism switched off explicitly, so
 * "no harness" never means "the shipped defaults". On arms spread over it.
 */
const MECHANISMS_OFF: HarnessConfig = { finalTurnThinking: "off", inputPrefetch: false }

/** Run one bench cell with the scripted policy: the mechanisms off, plus `harness` on top. */
async function runArm(task: BenchmarkTask, model: ModelVariant, policy: PolicyModel, harness?: HarnessConfig): Promise<Arm> {
  rmSync(WORK, { recursive: true, force: true })
  mkdirSync(WORK, { recursive: true })
  writeFixtures(task, WORK)
  const traceDir = join(WORK, ".trace")
  mkdirSync(traceDir, { recursive: true })
  const recorder = policyLLMLayer(policy, 1)
  const r = await dispatch(task, model, H3_VARIANT, WORK, 30_000, traceDir, {
    configure: (b) => {
      b.withReplayLLM(recorder.layer)
      b.withHarness({ ...MECHANISMS_OFF, ...(harness ?? {}) })
    },
  })
  const file = readdirSync(traceDir).find((f) => f.endsWith(".jsonl"))
  const activity = file ? mechanismActivity(await loadTrace(join(traceDir, file))) : new Set<string>()
  return { requests: recorder.calls.map((c) => canonical(c.req)), activity, status: r.status }
}

/** Activity keys naming `fragment` (e.g. `guard:input-prefetch`). */
const fired = (a: Arm, fragment: string): string[] => [...a.activity].filter((k) => k.includes(fragment))

interface Case {
  readonly task: BenchmarkTask
  readonly model: ModelVariant
  readonly policy: PolicyModel
  /** Why the predicate cannot fire (or fires) here. */
  readonly why: string
}

interface MechanismSpec {
  readonly name: string
  readonly on: HarnessConfig
  /** Activity-key fragment of the mechanism's `guard-fired` records (any outcome, stand-downs included). */
  readonly key: string
  /**
   * When set, the mechanism's Turn-0 wire effect is default-on for KV-cache
   * prefix stability (HIL R2): both arms already advertise this tool on Turn 0,
   * so `on.requests` equals `off.requests` while explicit enablement still
   * records `key` on calibrated runs.
   */
  readonly defaultOnTurn0Tool?: string
  readonly inactive: readonly Case[]
  readonly active: Case
}

const MECHANISMS: readonly MechanismSpec[] = [
  {
    name: "act-or-answer adaptive",
    on: { actOrAnswer: "adaptive" },
    key: "act-or-answer",
    inactive: [
      { task: READ_TASK, model: QWEN, policy: readThenAnswer, why: "the model calls the tool on its first turn: no observed stall" },
      { task: READ_TASK, model: SCRIPTED, policy: readThenAnswer, why: "same, scripted provider" },
    ],
    active: { task: READ_TASK, model: QWEN, policy: stallFirst, why: "a no-call first turn while file-read is owed" },
  },
  {
    name: "finalTurnThinking",
    on: { finalTurnThinking: "adaptive" },
    key: "guard:final_turn_thinking",
    inactive: [
      { task: READ_TASK, model: SCRIPTED, policy: readThenAnswer, why: "not a thinking model on Ollama" },
      { task: PLAIN_TASK, model: QWEN, policy: answerReady, why: "no declared tool work, so no answer-only final iteration" },
    ],
    active: { task: READ_TASK, model: QWEN, policy: readThenAnswer, why: "thinking model, tool work settled: the answer turn" },
  },
  {
    name: "inputPrefetch",
    on: { inputPrefetch: true },
    key: "guard:input-prefetch",
    inactive: [
      { task: PLAIN_TASK, model: QWEN, policy: answerReady, why: "the task names no input file" },
      { task: PLAIN_TASK, model: SCRIPTED, policy: answerReady, why: "same, scripted provider" },
    ],
    active: { task: READ_TASK, model: SCRIPTED, policy: readThenAnswer, why: "the task names data.txt, which exists" },
  },
  {
    name: "recallFromStart",
    on: { recallFromStart: true },
    key: "guard:recall-from-start",
    defaultOnTurn0Tool: "recall",
    inactive: [
      { task: READ_TASK, model: SCRIPTED, policy: readThenAnswer, why: "no uses-recall calibration" },
      { task: PLAIN_TASK, model: SCRIPTED, policy: answerReady, why: "same, plain task" },
    ],
    active: { task: READ_TASK, model: QWEN, policy: readThenAnswer, why: "uses-recall calibration, tools on the run" },
  },
]

/** All four on at once. */
const BUNDLE: HarnessConfig = Object.assign({}, ...MECHANISMS.map((m) => m.on))

describe("adaptive mechanisms: inactive = byte-identical to off", () => {
  it("A/A: two off runs send identical request streams (the serialization is stable)", async () => {
    for (const [task, model, policy] of [[READ_TASK, QWEN, readThenAnswer], [PLAIN_TASK, SCRIPTED, answerReady]] as const) {
      const a = await runArm(task, model, policy)
      const b = await runArm(task, model, policy)
      expect(a.requests.length).toBeGreaterThan(0)
      expect(b.requests).toEqual(a.requests)
    }
  }, 60_000)

  for (const m of MECHANISMS) {
    describe(m.name, () => {
      for (const c of m.inactive) {
        it(`inactive (${c.model.id}, ${c.task.id}: ${c.why}): no activation, requests identical to off`, async () => {
          const off = await runArm(c.task, c.model, c.policy)
          const on = await runArm(c.task, c.model, c.policy, m.on)
          expect(fired(on, m.key)).toEqual([])
          expect(on.status).toBe(off.status)
          expect(on.requests).toEqual(off.requests)
        }, 60_000)
      }

      const activeTitle = m.defaultOnTurn0Tool
        ? `active control (${m.active.model.id}, ${m.active.task.id}: ${m.active.why}): activation recorded, ${m.defaultOnTurn0Tool} already on Turn 0`
        : `active control (${m.active.model.id}, ${m.active.task.id}: ${m.active.why}): activation recorded, requests differ`
      it(activeTitle, async () => {
        const off = await runArm(m.active.task, m.active.model, m.active.policy)
        const on = await runArm(m.active.task, m.active.model, m.active.policy, m.on)
        expect(fired(off, m.key)).toEqual([])
        expect(fired(on, m.key).length).toBeGreaterThan(0)
        if (m.defaultOnTurn0Tool) {
          expect(off.requests[0]).toContain(`"name":${JSON.stringify(m.defaultOnTurn0Tool)}`)
          expect(on.requests).toEqual(off.requests)
        } else {
          expect(on.requests).not.toEqual(off.requests)
        }
      }, 60_000)
    })
  }

  it("bundle: all four on, none firing, is identical to off", async () => {
    for (const [task, model, policy] of [[PLAIN_TASK, SCRIPTED, answerReady], [READ_TASK, SCRIPTED, readThenAnswer]] as const) {
      // READ_TASK names an existing input, so input prefetch would fire there: bundle the other three.
      const harness: HarnessConfig = task === READ_TASK ? { ...BUNDLE, inputPrefetch: false } : BUNDLE
      const off = await runArm(task, model, policy)
      const on = await runArm(task, model, policy, harness)
      for (const mech of MECHANISMS) expect({ mechanism: mech.name, keys: fired(on, mech.key) }).toEqual({ mechanism: mech.name, keys: [] })
      expect(on.requests).toEqual(off.requests)
    }
  }, 60_000)
})
