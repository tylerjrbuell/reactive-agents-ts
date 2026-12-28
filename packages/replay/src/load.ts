import { existsSync } from "node:fs"
import { join, isAbsolute } from "node:path"
import { resolveReactiveAgentsHome } from "@reactive-agents/core"
import { loadTrace } from "@reactive-agents/trace"
import type { TraceEvent } from "@reactive-agents/trace"
import { ReplayLoadError } from "./errors.js"
import { buildToolTable } from "./tool-table.js"
import { buildLLMTable } from "./llm-table.js"
import type { RecordedRun } from "./types.js"

function searchDirs(): string[] {
    return [
        join(resolveReactiveAgentsHome(), "traces"),
        join(process.cwd(), ".reactive-agents", "traces"),
    ]
}

interface RunStartedShape {
    readonly kind: "run-started"
    readonly task: string
    readonly model: string
    readonly provider: string
    readonly config: Record<string, unknown>
}

export async function loadRecordedRun(idOrPath: string): Promise<RecordedRun> {
    const path = resolvePath(idOrPath)
    const trace = await loadTrace(path)
    const runStarted = trace.events.find(
        (e): e is TraceEvent & RunStartedShape => e.kind === "run-started",
    )
    if (!runStarted) {
        throw new ReplayLoadError({ message: `replay: no run-started event in ${path}` })
    }
    const toolTable = buildToolTable(trace.events)
    const llmTable = buildLLMTable(trace.events)
    return {
        runId: trace.runId,
        task: runStarted.task,
        model: runStarted.model,
        provider: runStarted.provider,
        config: runStarted.config,
        trace,
        toolTable,
        llmTable,
    }
}

function resolvePath(idOrPath: string): string {
    if (isAbsolute(idOrPath) && existsSync(idOrPath)) return idOrPath
    if (existsSync(idOrPath)) return idOrPath
    const dirs = searchDirs()
    for (const dir of dirs) {
        const candidate = join(dir, `${idOrPath}.jsonl`)
        if (existsSync(candidate)) return candidate
    }
    throw new ReplayLoadError({
        message: `replay: cannot resolve ${idOrPath}; searched ${dirs.join(", ")}`,
    })
}
