// File: src/spikes/catalyst-reality/scenarios.ts
import { mcpSchema } from "./s5-mcp-schema.js"
import { scratchReport } from "./s1-scratch-report.js"
import { shellExploration } from "./s4-shell-exploration.js"
import { spillRecall } from "./s3-spill-recall.js"
import { subagentContinue } from "./s2-subagent-continue.js"
import type { Scenario, ScenarioId } from "./types.js"

/** The five catalyst-reality scenarios, in suite order. */
export const SCENARIOS: ReadonlyArray<Scenario> = [scratchReport, subagentContinue, spillRecall, shellExploration, mcpSchema]

export const SCENARIO_IDS: ReadonlyArray<ScenarioId> = SCENARIOS.map((s) => s.id)

export function scenarioById(id: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.id === id)
}
