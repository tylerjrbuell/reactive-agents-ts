import { describe, test, expect } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadRecordedRun } from "../src/load.js"

const FIXTURE_DIR = join(import.meta.dir, "fixtures")

describe("loadRecordedRun", () => {
    test("loads JSONL from path and extracts metadata", async () => {
        const path = join(FIXTURE_DIR, "sample-trace.jsonl")
        const run = await loadRecordedRun(path)
        expect(run.runId).toBe("r-fix-1")
        expect(run.task).toBe("echo hello")
        expect(run.model).toBe("qwen3:14b")
        expect(run.provider).toBe("ollama")
        expect(run.trace.events.length).toBe(4)
        expect(run.toolTable.size).toBe(1)
    })

    test("resolves bare runId dynamically via REACTIVE_AGENTS_HOME", async () => {
        const priorHome = process.env.REACTIVE_AGENTS_HOME
        const isolatedHome = mkdtempSync(join(tmpdir(), "replay-home-iso-"))
        try {
            const tracesDir = join(isolatedHome, "traces")
            mkdirSync(tracesDir, { recursive: true })
            copyFileSync(
                join(FIXTURE_DIR, "sample-trace.jsonl"),
                join(tracesDir, "iso-replay-run.jsonl"),
            )
            process.env.REACTIVE_AGENTS_HOME = isolatedHome

            const run = await loadRecordedRun("iso-replay-run")
            expect(run.runId).toBe("r-fix-1")
            expect(run.task).toBe("echo hello")
        } finally {
            if (priorHome === undefined) delete process.env.REACTIVE_AGENTS_HOME
            else process.env.REACTIVE_AGENTS_HOME = priorHome
            rmSync(isolatedHome, { recursive: true, force: true })
        }
    })

    test("throws on unresolvable path", async () => {
        await expect(loadRecordedRun("/tmp/replay-nonexistent-xyz.jsonl")).rejects.toThrow(/cannot resolve/)
        const err = await loadRecordedRun("/tmp/replay-nonexistent-xyz.jsonl").catch((e: unknown) => e)
        expect((err as { _tag?: string })._tag).toBe("ReplayLoadError")
    })
})
