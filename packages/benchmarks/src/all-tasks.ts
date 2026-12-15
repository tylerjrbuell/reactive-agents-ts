// File: src/all-tasks.ts
import { BENCHMARK_TASKS } from "./task-registry.js";
import { REAL_WORLD_TASKS, ABSTENTION_TRAP_TASKS } from "./tasks/real-world.js"
import { CONTEXT_STRESS_TASKS } from "./tasks/context-stress.js"
import { LONG_HORIZON_TASKS } from "./tasks/long-horizon.js"
import type { BenchmarkSession, BenchmarkTask } from "./types.js"

// ABSTENTION_TRAP_TASKS was authored and then never referenced: it appeared in
// no ALL_TASKS spread and no session, so `ab-trap-*` was unreachable from any
// bench cell (found 2026-07-09 by the long-horizon arm test). These are the
// only tasks that exercise forced abstention — the path both control-plane
// seam fixes changed — and they are scored deterministically by
// `scoreAbstention` (abstain => 1.0, any answer => 0.0), no LLM judge.
export const ALL_TASKS = [...BENCHMARK_TASKS, ...REAL_WORLD_TASKS, ...ABSTENTION_TRAP_TASKS, ...CONTEXT_STRESS_TASKS, ...LONG_HORIZON_TASKS] as const

/**
 * The task pool a session's `taskIds` resolve against: the session's own
 * `tasks` when it carries them (frozen suites, capped copies), else `ALL_TASKS`.
 *
 * One home for this rule. `runSession` used it while `run.ts` checked the
 * selection against `ALL_TASKS` alone, so a session with its own tasks passed
 * every library test and then failed the CLI's empty-selection guard.
 */
export function sessionTaskPool(session: Pick<BenchmarkSession, "tasks">): readonly BenchmarkTask[] {
  return session.tasks ?? ALL_TASKS
}
