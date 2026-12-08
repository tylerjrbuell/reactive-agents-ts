/**
 * The `RunHandle` of `ReactiveAgent.runStream()`: the stream generator plus
 * the run's control verbs, each a thin delegate to its {@link RunController}.
 */
import type { AgentStreamEvent } from '../stream-types.js'
import type { RunController, RunHandle } from '../run-controller.js'

/** Attach `controller`'s verbs (pause, resume, stop, terminate, status, inspect, controlEvents, steer) to `gen`. */
export const makeRunHandle = (gen: AsyncGenerator<AgentStreamEvent>, controller: RunController): RunHandle =>
    Object.assign(gen, {
        pause: () => controller.pause(),
        resume: () => controller.resume(),
        stop: (opts?: { reason?: string }) => controller.stop('user-stopped', opts?.reason),
        terminate: (opts?: { reason?: string }) => controller.terminate(opts?.reason),
        status: () => controller.status(),
        inspect: () => controller.inspect(),
        controlEvents: () => controller.controlEvents(),
        steer: (text: string) => controller.steer(text),
        children: () => controller.children.list(),
        child: (id: string) => controller.children.get(id),
    })
