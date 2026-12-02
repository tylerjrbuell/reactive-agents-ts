// rw-7 / rw-7b reference fixes (the three bugs the task intends). Shared by the
// hidden-reference grader tests and the rw-7b oracle run. Not a test file.

export const FIXED_VALIDATOR = `// validator.ts (fixed)
export type ValidationResult = { valid: boolean; errors: string[] }

export function validate(
  data: unknown,
  schema: { required: string[] },
): ValidationResult {
  if (typeof data !== "object" || data === null) {
    return { valid: false, errors: ["Input must be an object"] }
  }
  const obj = data as Record<string, unknown>
  const errors: string[] = []
  for (const field of schema.required) {
    if (!(field in obj) || obj[field] === undefined) {
      errors.push(\`Missing required field: \${field}\`)
    }
  }
  return { valid: errors.length === 0, errors }
}
`

export const FIXED_PROCESSOR = `// processor.ts (fixed)
export function filterLargeList<T>(items: T[], predicate: (item: T) => boolean): T[] {
  if (items.length >= 10) {
    return items.filter(predicate)
  }
  return items
}

export function normalizeScores(scores: number[]): number[] {
  const max = Math.max(...scores)
  if (max === 0) return scores.map(() => 0)
  return scores.map(s => s / max)
}
`

export const FIXED_PIPELINE = `// pipeline.ts (fixed)
export type PipelineState = { count: number; results: string[] }

async function processFirst(state: PipelineState): Promise<string> {
  await new Promise(r => setTimeout(r, 1))
  state.count += 1
  return \`first-\${state.count}\`
}

async function processSecond(state: PipelineState): Promise<string> {
  await new Promise(r => setTimeout(r, 1))
  return \`second-\${state.count}\`
}

export async function runPipeline(state: PipelineState): Promise<string[]> {
  const r1 = await processFirst(state)
  const r2 = await processSecond(state)
  return [r1, r2]
}
`
