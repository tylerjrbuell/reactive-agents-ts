/**
 * run-durable.ts — run (or continue) one task with full durable wiring.
 *
 * Moved out of `reactive-agent.ts` (it shares the ledger-pinned shell's size
 * budget with nothing else): `run()` on a durable agent, `resumeRun`, `fork`
 * and `approveRun` / `denyRun` / `respondToInteraction` all run through
 * {@link runDurableRun}, so every run, a fresh one or a continued one,
 * checkpoints, registers as live (`agent.pauseRun` / `stopRun` reach it) and
 * ends in a status a host can act on:
 *
 *   - waiting on a person: `awaiting-approval` / `awaiting-interaction` (their
 *     own rails persist the pending row);
 *   - completed: `completed`;
 *   - anything else that ends the run before its work is done (a requested
 *     stop, a loop stop, a failed result, a thrown error): the run is left
 *     continuable by `agent.resumeRun` (`engine/run-interrupt.ts`).
 */
import { mkdirSync } from 'node:fs'
import { Effect } from 'effect'
import { unwrapErrorWithSuggestion } from '../errors.js'
import { RunController, installDurableCheckpointing } from '../run-controller.js'
import { makeChildAgents } from '../child-agents.js'
import { RunStoreService, type RunStore } from '../services/run-store.js'
import { durableStoreRef, runStoreLayerFor } from '../services/run-store-layer.js'
import type { DurableRetention } from '../services/run-store-retention.js'
import { checkpointCap, createDurableRun, persistApprovalPauseAt, persistInteractionPauseAt, seedFirstCheckpoint } from '../engine/durable-resume.js'
import { workspaceCarry } from '../engine/start-run.js'
import type { ActiveRuns } from '../engine/active-runs.js'
import type { SteerableRuns } from '../engine/steerable-runs.js'
import { bindSteeringEventsOnBus } from '../engine/steering-events.js'
import { generateTaskId } from '@reactive-agents/core'
import { originCarry, planPosture, seedCarry, sessionIdCarry, toolPostureCarry } from '../chat/todo-seed.js'
import { skillsCarry } from '../runtime-skills-layer.js'
import type { AgentResult } from '../builder/agent-result.js'
import { maxIterationsCarry, type DurableFacadeDeps, type RunDurableParams } from './durable-facade.js'

/** The durable config of an agent built with `.withDurableRuns()`: where its runs live and which live runs it holds. */
export interface DurableResumeConfig {
    readonly dir: string
    /** The `RunStore` supplied to `.withDurableRuns({ store })`; when set, nothing opens `<dir>/runs.db`. */
    readonly store?: RunStore
    readonly configHash: string
    /** Retention policy for finished runs (absent: the bounded default). */
    readonly retention?: DurableRetention
    /** The agent's live-run registry (absent on a config built without one: its runs cannot be paused by id). */
    readonly activeRuns?: ActiveRuns
    /**
     * The agent's per-run iteration cap (`.withMaxIterations()`, else the engine
     * default). A fork child gets this many iterations past its fork point.
     * Absent on a config built without it: a fork keeps the origin's cap.
     */
    readonly maxIterations?: number
}

/** What {@link runDurableRun} needs from the agent. */
export interface RunDurableDeps {
    readonly durableResume: DurableResumeConfig
    readonly agentId: string
    /** The agent's steerable-run registry; the run registers here so `agent.steer(runId, text)` reaches it. */
    readonly steerable?: SteerableRuns
    readonly runtime: DurableFacadeDeps['runtime']
    readonly buildRunTaskEffect: DurableFacadeDeps['buildRunTaskEffect']
}

/**
 * Run a task on the NON-streaming path with durable wiring: create the run
 * row, install per-iteration checkpointing, register the run as live, run to
 * its end and persist how it ended. Fresh runs (`run()`) and continued runs
 * (`resume` set: restored state, an approval decision, an answer, recovered
 * tool effects) share it, so a continued run checkpoints and can be paused
 * again.
 */
export const runDurableRun = async (deps: RunDurableDeps, params: RunDurableParams): Promise<AgentResult> => {
    const { dir, configHash, activeRuns, store } = deps.durableResume
    if (store === undefined) mkdirSync(dir, { recursive: true })
    const ref = durableStoreRef(deps.durableResume)
    const runStoreLayer = runStoreLayerFor(ref)

    // 1. Create (or replace) the run row. `row` holds what the record says now,
    //    so a leg started by an answer still names the run's lineage.
    const row = await Effect.runPromise(
        createDurableRun({
            ...ref,
            runId: params.runId,
            agentId: deps.agentId,
            task: params.task,
            configHash,
            ...(params.forkedFrom !== undefined ? { forkedFrom: params.forkedFrom } : {}),
            ...(params.forkedAtIteration !== undefined ? { forkedAtIteration: params.forkedAtIteration } : {}),
            ...(params.continuedFrom !== undefined ? { continuedFrom: params.continuedFrom } : {}), ...workspaceCarry(params.workspace),
            ...(params.modelOverride !== undefined ? { modelOverride: params.modelOverride } : {}),
            ...(params.userId !== undefined ? { userId: params.userId } : {}),
            ...(params.orgId !== undefined ? { orgId: params.orgId } : {}),
            ...(params.toolPosture !== undefined ? { toolPosture: params.toolPosture } : {}),
            ...(params.origin !== undefined ? { origin: params.origin } : {}),
        }),
    )
    const taskId = params.taskId ?? String(generateTaskId())
    if (params.resume !== undefined) {
        await Effect.runPromise(
            seedFirstCheckpoint({ ...ref, runId: params.runId, taskId, stateJson: params.resume.stateJson }),
        )
    }

    // Bound the store: prune finished runs (fail-soft, resumable runs untouched).
    await Effect.runPromise(
        Effect.flatMap(RunStoreService, (store) => store.prune(deps.durableResume.retention)).pipe(
            Effect.provide(runStoreLayer),
            Effect.catchAllCause(() => Effect.void),
        ),
    )

    // 2. RunController + durable checkpointing (the kernel captures the paused
    //    state at iteration+1 so resume restores `awaitingApprovalFor`).
    const controller = new RunController(new AbortController())
    const runChildren = activeRuns?.takeChildren(params.runId) ?? makeChildAgents()
    let parkedForPause = false
    const durable = installDurableCheckpointing(controller, {
        runId: params.runId,
        runStoreLayer,
        checkpointEvery: 1,
        task: params.task,
    })
    let release: () => void = () => undefined
    let releaseSteer: () => void = () => undefined

    try {
    // Registered inside the try so a defect below can never leak an entry.
    release = activeRuns?.register(params.runId, controller) ?? release
    // Steerable by the task id the kernel's events carry and by the durable run id.
    releaseSteer = deps.steerable?.register([taskId, params.runId], controller) ?? releaseSteer
    await deps.runtime.runPromise(bindSteeringEventsOnBus(controller, taskId))

    // 3. Run the pipeline; the controller (+ resume state when resuming)
    //    is bound into the run scope by the run entry.
    const resume = params.resume
    const recovered = resume?.recovered
    const answered = resume?.decision !== undefined || resume?.interaction !== undefined
    const cap = params.maxIterations === undefined && answered ? checkpointCap(resume.stateJson) : params
    const effectiveModelOverride = params.modelOverride ?? row.modelOverride
    const pipeline = deps.buildRunTaskEffect(params.input, {
        taskId,
        durableRunId: params.runId,
        ...(row.forkedFrom !== undefined ? { forkedFrom: row.forkedFrom } : {}),
        ...(row.continuedFrom !== undefined ? { continuedFrom: row.continuedFrom } : {}),
        ...(params.fileRoot !== undefined ? { fileRoot: params.fileRoot } : {}), ...originCarry(params.origin ?? row.origin), ...toolPostureCarry(params.toolPosture ?? row.toolPosture), ...sessionIdCarry(params.sessionId), ...workspaceCarry(params.workspace), ...skillsCarry(params.skills), ...seedCarry(params), ...planPosture(params.posture), ...maxIterationsCarry(cap),
        ...(params.sessionMessages?.length ? { sessionMessages: params.sessionMessages } : {}),
        ...(recovered !== undefined && recovered.receiptEffects.length > 0 ? { recoveredToolEffects: recovered.receiptEffects } : {}),
        runState: {
            runController: controller,
            childAgents: runChildren,
            ...(effectiveModelOverride !== undefined ? { modelOverride: effectiveModelOverride } : {}),
            ...(resume ? { resumeState: resume.stateJson } : {}),
            ...(resume?.decision ? { approvalDecision: resume.decision } : {}),
            ...(resume?.interaction ? { interactionResponse: resume.interaction } : {}),
            ...(recovered !== undefined && recovered.recoveredMap.size > 0 ? { recoveredToolEffects: recovered.recoveredMap } : {}),
        },
    })

        const result = await deps.runtime.runPromise(pipeline)
        // A pause is answered from its checkpoint: store it before the pause can be seen.
        if (result.status === 'awaiting-approval' || result.status === 'awaiting-interaction') await durable.flush()
        if (result.status === 'awaiting-approval' && result.pendingApproval) {
            // Paused — persist (status + pending row). Do NOT finish: the run
            // intentionally stays `awaiting-approval` until approve/deny.
            await Effect.runPromise(
                persistApprovalPauseAt({
                    ...ref,
                    runId: params.runId,
                    gate: {
                        gateId: result.pendingApproval.gateId,
                        toolName: result.pendingApproval.toolName,
                        args: result.pendingApproval.args,
                    },
                }),
            )
            if (activeRuns !== undefined) {
                activeRuns.parkChildren(params.runId, runChildren)
                parkedForPause = true
            }
        } else if (result.status === 'awaiting-interaction' && result.pendingInteraction) {
            // Agentic-UI interaction rail (Task 10): paused for user input —
            // persist (status + pending interaction row). Do NOT finish: the
            // run stays `awaiting-interaction` until respondToInteraction.
            await Effect.runPromise(
                persistInteractionPauseAt({
                    ...ref,
                    runId: params.runId,
                    interaction: {
                        interactionId: result.pendingInteraction.interactionId,
                        kind: result.pendingInteraction.kind,
                        prompt: result.pendingInteraction.prompt,
                        schemaJson: JSON.stringify(result.pendingInteraction.schema ?? {}),
                    },
                }),
            )
            if (activeRuns !== undefined) {
                activeRuns.parkChildren(params.runId, runChildren)
                parkedForPause = true
            }
        } else {
            // An interrupted run (stopped, loop-stopped, failed) says so on its result, with the resumable flag.
            const stop = await durable.settle(result)
            if (stop !== undefined) return withUnconsumedSteering({ ...result, stop, resumable: true }, controller)
        }
        return withUnconsumedSteering(result, controller)
    } catch (e) {
        const message: unknown = typeof e === 'object' && e !== null ? Reflect.get(e, 'message') : undefined
        await durable.interrupt('error', typeof message === 'string' ? message : String(e))
        throw unwrapErrorWithSuggestion(e)
    } finally {
        if (!parkedForPause) {
            await Effect.runPromise(runChildren.close()).catch(() => undefined)
        }
        release()
        releaseSteer()
    }
}

/** `result` with the steering the kernel never applied (closes the run's steering queue). */
const withUnconsumedSteering = (result: AgentResult, controller: RunController): AgentResult => {
    const unconsumedSteering = controller.takeUnconsumedSteering()
    return unconsumedSteering === undefined ? result : { ...result, unconsumedSteering }
}
