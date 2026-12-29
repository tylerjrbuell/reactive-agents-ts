// File: src/spikes/catalyst-reality/check-script.ts
//
// Builds the hidden `hidden-check.ts` every scenario is graded by: the bench's own
// graded-check harness (`N pass` / `M fail`, partial credit) plus small file helpers.
// The script runs with the run's working dir as cwd; absolute paths (a call log under
// `cellDir`, a throwaway repo) are baked in by the scenario factory.
import { gradedCheckHarness } from "../../tasks/graded-check.js"
import type { BenchmarkTask, TaskFixture } from "../../types.js"

export const HIDDEN_CHECK_PATH = "hidden-check.ts"

/** Wrap check bodies (`check("name", () => boolean)` lines) into a runnable hidden script. */
export function hiddenCheck(body: string): TaskFixture {
  return {
    path: HIDDEN_CHECK_PATH,
    content: `${gradedCheckHarness()}
import { existsSync, readFileSync, readdirSync } from "node:fs"
const read = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "")
const json = (p: string) => JSON.parse(read(p))
const lines = (p: string): string[] => read(p).split("\\n").filter((l) => l.length > 0)
${body}
report()
`,
  }
}

/** Score as the bench does: run the hidden script, parse partial credit. */
export const VERIFIABLE_CRITERIA: NonNullable<BenchmarkTask["successCriteria"]> = {
  type: "verifiable",
  command: `bun ${HIDDEN_CHECK_PATH}`,
  partialCredit: true,
}

/** JSON string literal safe to embed in generated TypeScript. */
export const lit = (v: unknown): string => JSON.stringify(v)
