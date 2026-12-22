/**
 * Capability / progress-control withers for ReactiveAgentBuilder
 * (2026-10-20 builder decomp, GH #218 / HS-248).
 *
 * Class methods on the builder are thin delegates that mutate state via these
 * helpers and return `this` for chaining; public-contract JSDoc moved verbatim.
 */
import { BuildValidationError } from '../../build-validation.js'
import type { CostTrackingOptions } from '../types.js'
import type { BuilderState } from './_state.js'
import type { SkillsOptions } from '../../runtime-skills-layer.js'
import { requiresTools } from '../../chat.js'

/**
 * Enable cost tracking to monitor token consumption and estimate USD costs.
 *
 * Optionally provide budget limits to enforce spending caps.
 *
 * @param options - Optional budget limit configuration (USD)
 * @param options.perRequest - Maximum cost per single LLM request (USD). Default: $1.00
 * @param options.perSession - Maximum cost per session (USD). Default: $5.00
 * @param options.daily - Maximum daily spend (USD). Default: $25.00
 * @param options.monthly - Maximum monthly spend (USD). Default: $200.00
 * @returns `this` for chaining
 * Composable equivalent: `.withObservability({ costs: ... })` for the
 *   tracking, `.withBudget(...)` for spend caps (master plan §11.4).
 *   Cost tracking also rides the observability stack.
 */
export const applyWithCostTracking = (state: BuilderState, options?: CostTrackingOptions) => {
    state._enableCostTracking = true
    if (options) {
        if (options.store !== undefined) {
            const missing = ['loadSpend', 'addSpend', 'close'].filter(
                (m) => typeof Reflect.get(Object(options.store), m) !== 'function',
            )
            if (missing.length > 0) {
                throw new BuildValidationError([
                    `withCostTracking(): \`store\` must be a BudgetStore; missing method(s) ${missing.map((m) => `\`${m}\``).join(', ')}.`,
                ])
            }
        }
        state._costTrackingOptions = options
    }
}


/**
 * Enable cross-task self-improvement — the agent learns from past execution outcomes.
 *
 * Requires memory tier 2. When enabled, the agent logs which reasoning strategies
 * succeeded or failed on similar tasks and biases future strategy selection toward
 * strategies with higher success rates.
 *
 * @returns `this` for chaining
 * @see {@link HarnessProfile.intelligent} — composable preset that
 *   bundles this into the compounding cross-session learning surface.
 */
export const applyWithSelfImprovement = (state: BuilderState, ) => {
    state._enableSelfImprovement = true
}


/**
 * Enable ExperienceStore cross-agent learning.
 *
 * Records tool-use patterns and queries them at bootstrap to surface tips from
 * prior runs. Tips are injected into the execution context as `experienceTips`.
 *
 * @returns `this` for chaining
 * @see {@link HarnessProfile.intelligent} — composable preset that
 *   bundles this into the cross-agent learning surface.
 */
export const applyWithExperienceLearning = (state: BuilderState, ) => {
    state._enableExperienceLearning = true
}


/**
 * Enable health checks for this agent.
 *
 * Adds an `agent.health()` method that returns the current health status
 * with individual check results. Useful for Kubernetes liveness/readiness probes.
 *
 * @returns `this` for chaining
 * Composable equivalent: `.withObservability({ health: true })` —
 *   health checks also ride the observability stack.
 */
export const applyWithHealthCheck = (state: BuilderState, ) => {
    state._enableHealthCheck = true
}


/**
 * Require the run to use at least N iterations (one model call each, the unit
 * `result.metadata.iterations` reports). When the first pass answers in fewer
 * iterations, the engine runs continuation passes, each shown the previous answer,
 * until the run's iteration count reaches N or a continuation fails, returns no
 * output or adds no iteration. Iterations of every pass count, with or without a tool call.
 *
 * Changed 2026-11-18: before, the floor ran N continuation passes no matter
 * how many iterations the first pass used.
 * @param n - Minimum number of iterations the run must use
 * @returns `this` for chaining
 * Composable equivalent: the `.compose(...)` minimum-iteration
 *   killswitch variant.
 */
export const applyWithMinIterations = (state: BuilderState, n: number) => {
    state._minIterations = n
}


/**
 * Set the maximum number of reasoning iterations the agent can perform.
 *
 * Higher values allow more complex reasoning but increase execution time and token cost.
 * The agent stops earlier if it finds a final answer.
 *
 * @param n - Maximum iterations (typically 5-15)
 * @returns `this` for chaining
 * @default 10
 */
export const applyWithMaxIterations = (state: BuilderState, n: number) => {
    state._maxIterations = n
}


/**
 * Provide background data injected into the reasoning memory context.
 * Unlike systemPrompt (instructions), taskContext is treated as grounding
 * data — facts about the current task, project, or environment.
 * @param context - Key-value pairs injected as a "Task Context" section
 * @returns `this` for chaining
 * Composable equivalent: `.compose(h => h.on('prompt.system', ...))`
 *   with task-context formatting.
 */
export const applyWithTaskContext = (state: BuilderState, context: Record<string, string>) => {
    state._taskContext = context
}


/**
 * Validate the final output before accepting it. If validation fails, the
 * feedback is injected as context and the agent retries (up to maxRetries times).
 * @param validator - Returns { valid, feedback? }; feedback is shown to the agent on retry
 * @param options.maxRetries - Max retry attempts on validation failure (default: 2)
 * @returns `this` for chaining
 * Composable equivalent: `.compose(h => h.before('finalize', validatorFn))`
 *   on the output-assembly chokepoint.
 */
export const applyWithOutputValidator = (state: BuilderState,     validator: (output: string) => { valid: boolean; feedback?: string },
    options?: { maxRetries?: number }) => {
    state._outputValidator = validator
    state._outputValidatorOptions = options
}


/**
 * Provide a custom termination predicate. After each reasoning result, this
 * function is called with the output. If it returns false, the agent re-runs
 * with the prior output as context, up to 3 additional times.
 * @param fn - Predicate receiving { output: string }; return true to accept the result
 * @returns `this` for chaining
 * Composable equivalent: `.compose(h => h.on('arbitrator.decide', fn))`
 *   — termination predicates also compose through the arbitrator
 *   chokepoint.
 */
export const applyWithCustomTermination = (state: BuilderState, fn: (state: { output: string }) => boolean) => {
    state._customTermination = fn
}


/** How `chat()` picks the tool loop: by capability (default), by message wording, or a custom classifier. */
export type ToolIntent = "capability" | "message" | ((message: string) => boolean)

/**
 * Override how `agent.chat()` / `session.chat()` choose between the direct-LLM
 * path and the tool loop for this agent.
 *
 * Default (no call, or `"capability"`): an agent with any tool that does work
 * (custom, MCP, sub-agent, terminal, opted-in built-in, documents) takes the
 * tool loop for every message, and the model can still answer directly via
 * `final-answer` in one iteration; an agent with none stays on the direct path.
 * The decision comes from what the agent can do, never from the message wording.
 *
 * - `"message"`: opt back in to the legacy wording heuristic (`requiresTools()`):
 *   only messages phrased like an action ("search for ...", "fetch ...") take the
 *   tool loop. Misroutes ordinary phrasings ("what is the price of bitcoin?").
 * - function: your own classifier; receives the raw message, return true for the tool loop.
 *
 * Precedence per call: explicit `chat(msg, { useTools })` always wins, then this
 * setting, then the capability default.
 * @param intent - `"capability"` | `"message"` | a `(message) => boolean` classifier
 * @returns `this` for chaining
 */
export const applyWithToolIntent = (state: BuilderState, intent: ToolIntent) => {
    state._toolIntentClassifier =
        intent === "capability" ? undefined : intent === "message" ? requiresTools : intent
}


/**
 * Persist learned skills across sessions via `@reactive-agents/memory`
 * `SkillStoreService`.
 *
 * Requires memory to be enabled (via `.withMemory()`). When unset, defaults
 * to `true` when memory is enabled — graduates M6 "learning transfers within
 * session but doesn't persist" verdict to KEEP by activating the existing
 * skill-persistence write path in the reactive-intelligence learning engine.
 *
 * Without memory, this flag is ignored: `SkillStoreService` is not in the
 * layer and `agent.skills()` silently returns `[]` via
 * `Effect.serviceOption` at `reactive-agent.ts:370`.
 *
 * @param enabled - When `true` (default), wire `SkillStoreServiceLive`;
 *                  when `false`, explicitly disable even if memory is on.
 * @returns `this` for chaining
 * @see {@link HarnessProfile.intelligent} — composable preset that
 *   bundles this (`enableSkillPersistence: true`) with compounding
 *   cross-session learning. `HarnessProfile.lean()` is the opt-out.
 */
export const applyWithSkillPersistence = (state: BuilderState, enabled: boolean = true) => {
    state._skillPersistence = enabled
}

/**
 * Apply `.withDebrief(enabled)` — synthesize and store a post-run debrief.
 *
 * Unset, a debrief follows memory: on with `.withMemory()`, off without it.
 * `true` turns it on with memory off (the debrief is written to the debrief
 * store, a small SQLite table, without the rest of the memory stack);
 * `false` turns it off with memory on.
 *
 * @param enabled - `true` (default) or `false`
 */
export const applyWithDebrief = (state: BuilderState, enabled: boolean = true) => {
    state._debrief = enabled
}


/**
 * Enable Living Skills. Skills are discovered PER RUN at the run's file root
 * (run `workspace` > `.withTools({ workspace })` > ambient `withFileRoot()` >
 * `process.cwd()`), listed as `<available_skills>`, and the relevant or
 * pinned ones are injected in full at bootstrap.
 *
 * `.withSkills()` with no argument discovers workspace skills only. Scan
 * order, earlier wins on a name collision: `<root>/.<agentId>/skills`,
 * `<root>/.agents/skills`, `paths`, `<root>/.claude/skills`, then (only with
 * `global: true`) `~/.agents/skills` and `~/.reactive-agents/skills`.
 *
 * The former `packages` / `evolution` / `overrides` keys were
 * accepted-but-ignored and were removed in v0.14; passing them throws.
 *
 * @param config.paths - Extra skill directories (`<skill>/SKILL.md`
 *   subfolders, agentskills.io layout). Relative paths resolve against the
 *   run's file root, not `process.cwd()`.
 * @param config.activate - Skill names to ALWAYS load: their full
 *   instructions are injected into the agent's context at bootstrap so the
 *   procedure is present before it acts, instead of being merely
 *   discoverable. Task-relevant skills are also auto-activated; this is the
 *   deterministic override. Per run: `agent.run(task, { skills: { activate } })`.
 * @param config.global - Also scan the user-global skill dirs (default `false`).
 * @param config.workspace - Scan the default workspace dirs
 *   `<root>/.<agentId>/skills`, `<root>/.agents/skills` and
 *   `<root>/.claude/skills` (default `true`). `false` keeps a crowded skill
 *   folder out of the catalog; `paths`, global dirs and learned skills still
 *   load, and `{ workspace: false }` with no `paths` is valid.
 *   Example: `.withSkills({ workspace: false, paths: ["./team-skills"] })`.
 * @see {@link HarnessProfile.intelligent} — composable preset where
 *   skills graduate as part of the compounding-intelligence stack.
 */
export const applyWithSkills = (state: BuilderState, config?: SkillsOptions) => {
    const cfg = (config ?? {}) as SkillsOptions & Record<string, unknown>
    for (const removed of ['packages', 'evolution', 'overrides']) {
        if (removed in cfg) {
            throw new Error(
                `.withSkills({ ${removed} }) was a no-op (the key was accepted but never read) and was removed in v0.14; see DEBT-REGISTER P0-10. Pass { paths, activate, global, workspace } only.`
            )
        }
    }
    state._skillsConfig = {
        ...(cfg.paths?.length ? { paths: [...cfg.paths] } : {}),
        ...(cfg.activate?.length ? { activate: [...cfg.activate] } : {}),
        ...(cfg.global === true ? { global: true } : {}),
        ...(cfg.workspace === false ? { workspace: false } : {}),
    }
}
