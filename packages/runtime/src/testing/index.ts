// File: src/testing/index.ts
//
// `@reactive-agents/runtime/testing` — Internal test support — unstable, not
// part of the public API.

export {
  FIXTURE_AGENT_ID,
  makeExecutionContext,
  makeModelCalibration,
  makePhaseDeps,
  makeRuntimeConfig,
  makeTask,
  makeTaskResult,
  passThroughHooks,
  type TaskOverrides,
  type TaskResultOverrides,
} from "./runtime-fixtures.js";

// RunStore conformance suite for any backend (imports `bun:test`; never from the main entry).
export { runRunStoreContract } from "./run-store-contract.js";
