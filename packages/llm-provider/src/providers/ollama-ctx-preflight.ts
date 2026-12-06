import { Effect } from 'effect'
import { runLogOnStderr } from '../stderr-log.js'

/**
 * ollama-ctx-preflight.ts — warn when Ollama loaded a model with a smaller
 * context than the one the harness requested.
 *
 * Ollama truncates a prompt silently when the loaded context length is below
 * what the caller sized its prompt for. `GET /api/ps` reports the loaded
 * `context_length` per running model, so a one-time best-effort comparison per
 * (endpoint, model, num_ctx) surfaces the mismatch as a structured warning.
 *
 * Contract: never blocks or fails a model call. The check runs in the
 * background, each probe is timeout-bounded, a model not yet loaded is
 * re-probed on a short schedule, and every failure is swallowed.
 */

/** Outcome of one preflight run (exposed for tests). */
export type OllamaCtxPreflightResult = 'ok' | 'mismatch' | 'unknown'

export interface OllamaCtxPreflightTarget {
    readonly model: string
    readonly endpoint: string
    readonly headers?: Record<string, string>
}

/** Test seams; production callers pass none. */
export interface OllamaCtxPreflightOptions {
    readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
    /** Waits (ms) before each /api/ps probe; a not-yet-loaded model is re-probed. */
    readonly delaysMs?: ReadonlyArray<number>
    /** Per-probe timeout (ms). */
    readonly probeTimeoutMs?: number
    readonly onWarn?: (fields: Record<string, string | number>) => void
}

const DEFAULT_DELAYS_MS: ReadonlyArray<number> = [1_000, 5_000, 15_000]
const DEFAULT_PROBE_TIMEOUT_MS = 2_000

const seen = new Set<string>()

/** Forget which (endpoint, model, num_ctx) triples were already checked. */
export const resetOllamaCtxPreflightForTests = (): void => seen.clear()

/**
 * Read a model's loaded `context_length` from a `GET /api/ps` body.
 * `'not-loaded'` when the server lists no runner for the model; undefined
 * when the body or the field is malformed. Shared with the capability probe
 * (ollama-context-window.ts) so the two never parse /api/ps differently.
 */
export const loadedContextLength = (
    body: unknown,
    model: string,
): number | undefined | 'not-loaded' => {
    const models = (body as { models?: unknown })?.models
    if (!Array.isArray(models)) return undefined
    const entry = models.find((m: { name?: unknown; model?: unknown }) =>
        [m?.name, m?.model].some((n) => n === model || n === `${model}:latest`),
    ) as { context_length?: unknown } | undefined
    if (entry === undefined) return 'not-loaded'
    return typeof entry.context_length === 'number' ? entry.context_length : undefined
}

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
        const t = setTimeout(resolve, ms)
        // Never keep a process alive for a background diagnostic.
        ;(t as { unref?: () => void }).unref?.()
    })

/**
 * Probe `/api/ps` until the model shows up, then compare its loaded context
 * length with `numCtx`. Emits one structured warning on a shortfall.
 */
export const runOllamaCtxPreflight = async (
    numCtx: number,
    target: OllamaCtxPreflightTarget,
    opts: OllamaCtxPreflightOptions = {},
): Promise<OllamaCtxPreflightResult> => {
    const doFetch = opts.fetchImpl ?? fetch
    const timeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    for (const delay of opts.delaysMs ?? DEFAULT_DELAYS_MS) {
        await sleep(delay)
        try {
            const res = await doFetch(`${target.endpoint.replace(/\/+$/, '')}/api/ps`, {
                headers: target.headers,
                signal: AbortSignal.timeout(timeoutMs),
            })
            if (!res.ok) return 'unknown'
            const loaded = loadedContextLength(await res.json(), target.model)
            if (loaded === 'not-loaded') continue
            if (loaded === undefined) return 'unknown'
            if (loaded >= numCtx) return 'ok'
            const fields = {
                model: target.model,
                requestedNumCtx: numCtx,
                loadedContextLength: loaded,
                remedy: 'raise OLLAMA_CONTEXT_LENGTH on the Ollama server or lower num_ctx',
            }
            if (opts.onWarn) opts.onWarn(fields)
            else
                runLogOnStderr(
                    Effect.logWarning(
                        'ollama-context-shortfall: loaded context is smaller than requested num_ctx; Ollama will silently truncate the prompt',
                    ).pipe(Effect.annotateLogs(fields)),
                )
            return 'mismatch'
        } catch {
            return 'unknown'
        }
    }
    return 'unknown'
}

/**
 * Pass-through wrapper for the `num_ctx` binding: returns `numCtx` unchanged
 * and, once per (endpoint, model, num_ctx), starts the background check.
 * No-op when no `num_ctx` is requested.
 */
export const watchOllamaLoadedCtx = (
    numCtx: number | undefined,
    target: OllamaCtxPreflightTarget,
    opts?: OllamaCtxPreflightOptions,
): number | undefined => {
    if (numCtx === undefined) return numCtx
    const key = `${target.endpoint}|${target.model}|${numCtx}`
    if (seen.has(key)) return numCtx
    seen.add(key)
    void runOllamaCtxPreflight(numCtx, target, opts)
    return numCtx
}
