import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { applyStrategySwitch } from "../../src/kernel/loop/runner-helpers/strategy-switch.js"
import { initialKernelState, transitionState } from "../../src/kernel/state/kernel-state.js"
import {
  makeKernelContext,
  makeKernelHooks,
  makeKernelInput,
  makeKernelRunOptions,
} from "../../src/testing/kernel-fixtures.js"

// Seam pin: the demand-policy num_ctx high-water mark describes the run (Ollama
// reloads the model on any num_ctx change), so a strategy switch must carry it.
// The same run keeps one model and `nextNumCtx` re-caps at the effective ceiling
// each call, so a carried mark cannot exceed the window.
describe("numCtxHighWater survives a strategy switch", () => {
  test("a populated high-water mark is kept by the switched pass", async () => {
    const options = makeKernelRunOptions({ strategy: "react" })
    const input = makeKernelInput({ task: "t" })
    const context = makeKernelContext({ input })
    const prior = transitionState(initialKernelState(options), { meta: { numCtxHighWater: 16384 } })
    const result = await Effect.runPromise(
      applyStrategySwitch({
        state: prior, currentInput: input, context, options, hooks: makeKernelHooks(),
        triedStrategies: ["react"], switchCount: 0, fromStrategy: "react", toStrategy: "plan-execute-reflect",
        failureReason: "loop",
      }),
    )
    expect(result.state.meta.numCtxHighWater).toBe(16384)
  })
})
