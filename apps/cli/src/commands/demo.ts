import * as readline from 'node:readline'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import chalk from 'chalk'
import { Effect, Schema } from 'effect'
import { ReactiveAgents, type ProviderName } from '@reactive-agents/runtime'
import { defineTool } from '@reactive-agents/tools'
import { resolveOllamaEndpoint } from '@reactive-agents/llm-provider'
import { providerDefaultModel } from 'create-reactive-agent'
import {
    banner,
    kv,
    muted,
    divider,
    agentResponse,
    metricsSummary,
} from '../ui.js'
import { demoResponses, DEMO_TASK } from './demo-responses.js'
import { detectPackageManager, installCommand } from '../runtime.js'

// ── Hacker News tool — self-contained, no API key required ─────────────────
// Live demo proof: the agent fetches the current HN front page (live data,
// not training-data regurgitation) and summarizes it. Defined with the
// canonical `defineTool` factory + Effect Schema so it follows the same
// patterns the rest of the framework recommends.
const getHnPostsTool = defineTool({
    name: 'get-hn-posts',
    description:
        'Fetch current Hacker News front-page stories (title, score, url) via the official API.',
    input: Schema.Struct({
        count: Schema.Number,
    }),
    riskLevel: 'low',
    timeoutMs: 20_000,
    handler: ({ count }) =>
        Effect.tryPromise({
            try: async () => {
                const n = Math.min(10, Math.max(1, count || 5))
                const listRes = await fetch(
                    'https://hacker-news.firebaseio.com/v0/topstories.json'
                )
                if (!listRes.ok) {
                    throw new Error(`HN topstories HTTP ${listRes.status}`)
                }
                const ids = (await listRes.json()) as number[]
                const slice = ids.slice(0, n)
                const items = await Promise.all(
                    slice.map(async (id) => {
                        const r = await fetch(
                            `https://hacker-news.firebaseio.com/v0/item/${id}.json`
                        )
                        if (!r.ok) {
                            throw new Error(`HN item ${id} HTTP ${r.status}`)
                        }
                        return r.json() as Promise<{
                            title?: string
                            score?: number
                            url?: string
                        }>
                    })
                )
                return items.map((it, i) => ({
                    id: slice[i],
                    title: it.title ?? '(no title)',
                    score: it.score ?? 0,
                    url:
                        it.url ??
                        `https://news.ycombinator.com/item?id=${slice[i]}`,
                }))
            },
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
        }),
})

const VIOLET = '#8b5cf6'
const CYAN = '#06b6d4'

type ProviderInfo = { provider: ProviderName; model: string; label: string }

function renderModelColumns(models: string[]): void {
    const termWidth = process.stdout.columns ?? 80
    const idxWidth = String(models.length).length
    const longestName = models.reduce((n, m) => Math.max(n, m.length), 0)
    const cellWidth = idxWidth + 2 + longestName + 2 // "NN  name  "
    const cols = Math.max(1, Math.floor((termWidth - 2) / cellWidth))
    const rows = Math.ceil(models.length / cols)

    for (let r = 0; r < rows; r++) {
        const parts: string[] = []
        for (let c = 0; c < cols; c++) {
            const i = c * rows + r
            if (i >= models.length) continue
            const n = String(i + 1).padStart(idxWidth)
            const name = models[i]!.padEnd(longestName)
            parts.push(`${chalk.hex(CYAN)(n)}  ${name}`)
        }
        console.log(`  ${parts.join('  ')}`)
    }
}

/** A pulled Ollama model as `/api/tags` lists it (`size` in bytes). */
export interface PulledOllamaModel {
    readonly name: string
    readonly size?: number
    /** Listed by newer Ollama versions, e.g. `["completion", "tools"]`. */
    readonly capabilities?: ReadonlyArray<string>
}

/** Embedding-only models cannot answer, so the demo never picks one itself. */
const canChat = (m: PulledOllamaModel): boolean =>
    !/embed/i.test(m.name) &&
    (m.capabilities === undefined || m.capabilities.includes('completion'))

/**
 * The model the demo uses when nobody picks one: the scaffolder's default
 * Ollama model (`qwen3:4b`) when it is pulled, else the smallest pulled chat
 * model (a model with no listed size sorts last), else the first. The first
 * listed model can be a 30+ GB model that takes a minute per answer, which
 * is no "see an agent run" demo.
 *
 * @param models - Pulled models in `/api/tags` order.
 * @returns The model name, or `null` when none is pulled.
 */
export function preferredOllamaModel(
    models: ReadonlyArray<PulledOllamaModel>
): string | null {
    if (models.length === 0) return null
    const fallback = providerDefaultModel('ollama')
    if (models.some((m) => m.name === fallback)) return fallback
    const chat = models.filter(canChat)
    const candidates = chat.length > 0 ? chat : models
    let best = candidates[0]!
    for (const m of candidates) {
        if ((m.size ?? Infinity) < (best.size ?? Infinity)) best = m
    }
    return best.name
}

async function pickOllamaModel(
    pulled: ReadonlyArray<PulledOllamaModel>
): Promise<string | null> {
    const preferred = preferredOllamaModel(pulled)
    if (preferred === null) return null
    const models = pulled.map((m) => m.name)
    if (models.length === 1 || !process.stdin.isTTY) return preferred

    console.log(
        chalk.hex(VIOLET).bold('🦙 Ollama models available ') +
            muted(`(${models.length})`)
    )
    renderModelColumns(models)
    console.log()

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
    })

    return new Promise((resolve) => {
        const ask = (): void => {
            rl.question(
                chalk.dim(
                    `Select a model [1-${models.length}] or filter text (Enter: ${preferred}): `
                ),
                (answer) => {
                    const trimmed = answer.trim()
                    if (trimmed === '') {
                        rl.close()
                        resolve(preferred)
                        return
                    }
                    const asNum = Number(trimmed)
                    if (
                        Number.isInteger(asNum) &&
                        asNum >= 1 &&
                        asNum <= models.length
                    ) {
                        rl.close()
                        resolve(models[asNum - 1]!)
                        return
                    }
                    const needle = trimmed.toLowerCase()
                    const matches = models.filter((m) =>
                        m.toLowerCase().includes(needle)
                    )
                    if (matches.length === 1) {
                        rl.close()
                        resolve(matches[0]!)
                        return
                    }
                    if (matches.length === 0) {
                        console.log(
                            muted(`  no match for "${trimmed}" — try again`)
                        )
                        ask()
                        return
                    }
                    console.log(
                        muted(
                            `  ${matches.length} matches for "${trimmed}":`
                        )
                    )
                    renderModelColumns(matches)
                    ask()
                }
            )
        }
        ask()
    })
}

/** Find a reachable Ollama with at least one pulled model (exported for tests). */
export async function detectOllama(): Promise<ProviderInfo | null> {
    // Same resolution the provider uses (OLLAMA_ENDPOINT, then Ollama's own
    // OLLAMA_HOST, then OLLAMA_BASE, then localhost): detecting on a different
    // host than the run talks to would pick a model that is not there.
    const endpoint = resolveOllamaEndpoint()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    try {
        const response = await fetch(`${endpoint}/api/tags`, {
            signal: controller.signal,
        })
        if (!response.ok) return null

        const data = (await response.json()) as {
            models?: Array<PulledOllamaModel>
        }
        const model = await pickOllamaModel(data.models ?? [])
        if (!model) return null

        return {
            provider: 'ollama',
            model,
            label: `Ollama · ${model}`,
        }
    } catch {
        return null
    } finally {
        clearTimeout(timer)
    }
}

async function detectProvider(): Promise<ProviderInfo | null> {
    // Check Ollama first
    const ollama = await detectOllama()
    if (ollama) return ollama

    if (process.env.ANTHROPIC_API_KEY) {
        return {
            provider: 'anthropic',
            model: 'claude-haiku-4-5-20251001',
            label: 'Anthropic · claude-haiku-4-5',
        }
    }
    if (process.env.OPENAI_API_KEY) {
        return {
            provider: 'openai',
            model: 'gpt-4o-mini',
            label: 'OpenAI · gpt-4o-mini',
        }
    }
    if (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY) {
        return {
            provider: 'gemini',
            // Same default the scaffolder writes (create-reactive-agent).
            model: providerDefaultModel('google'),
            label: `Google · ${providerDefaultModel('google')}`,
        }
    }
    return null
}

async function runLiveDemo(detected: ProviderInfo): Promise<void> {
    console.log(chalk.hex(VIOLET).bold('🎯 Task'))
    console.log(kv('Prompt', DEMO_TASK))
    console.log(kv('Provider', chalk.hex(CYAN)(detected.label)))
    console.log(kv('Mode', chalk.green('live agent run')))
    console.log()

    const agent = await ReactiveAgents.create()
        .withName('demo-agent')
        .withProvider(detected.provider)
        .withModel(detected.model)
        .withReasoning()
        .withObservability()
        .withTools({ tools: [getHnPostsTool] })
        .build()

    const startTime = Date.now()
    const result = await agent.run(DEMO_TASK)
    const duration = Date.now() - startTime

    console.log()
    agentResponse(result.output ? String(result.output) : '(no output)')
    console.log()

    // Count distinct tools the agent invoked. The canonical source is
    // `metadata.toolCalls` (one entry per action step, derived from
    // reasoningSteps by the execution engine). Fall back to the debrief's
    // per-tool tally when a build doesn't surface it.
    const meta = result.metadata
    // Terminal/orchestration plumbing — not "real work" tools. Mirrors
    // META_TOOL_NAMES in sub-agent-executor.ts so the count reflects the
    // tools the agent actually used (e.g. get-hn-posts), not final-answer.
    const META_TOOL_NAMES: ReadonlySet<string> = new Set([
        'final-answer',
        'context-status',
        'brief',
        'pulse',
        'find',
        'recall',
        'checkpoint',
    ])
    const namesFrom = (
        entries: ReadonlyArray<{ readonly name: string }> | undefined
    ): string[] =>
        Array.from(
            new Set(
                (entries ?? [])
                    .map((t) => t.name)
                    .filter((n) => n.length > 0 && !META_TOOL_NAMES.has(n))
            )
        )
    const fromCalls = namesFrom(meta.toolCalls)
    const toolsCount = (
        fromCalls.length > 0 ? fromCalls : namesFrom(result.debrief?.toolsUsed)
    ).length

    metricsSummary({
        duration: meta.duration ?? duration,
        steps: meta.stepsCount ?? 1,
        tokens: meta.tokensUsed,
        tools: toolsCount,
        success: result.success,
    })
    console.log()
}

/**
 * The no-provider path: print a recorded example and say so. No model runs,
 * so it prints no duration, step or token figures: invented numbers shown as
 * if measured would break the honest-claims rule.
 */
function runReplayDemo(): void {
    console.log(
        chalk.hex(VIOLET)('ℹ') +
            ' ' +
            chalk.dim(
                'No model provider found (no API key, no local Ollama): showing a recorded example. No model is called.'
            )
    )
    console.log(
        '  ' +
            chalk.hex(CYAN)(
                'For a live run: start Ollama (ollama pull qwen3:4b) or set ANTHROPIC_API_KEY, ' +
                    'OPENAI_API_KEY or GOOGLE_API_KEY, then run rax demo again.'
            )
    )
    console.log()

    console.log(chalk.hex(VIOLET).bold('🎯 Task'))
    console.log(kv('Prompt', DEMO_TASK))
    console.log(kv('Mode', muted('recorded example (not a live run)')))
    console.log()

    console.log(muted('  Recorded steps:'))
    for (const step of [
        'Calls get-hn-posts to fetch the Hacker News front page',
        'Formats the 5 stories as a numbered list',
        'Writes a one-paragraph summary of the themes',
    ]) {
        console.log(`  ${chalk.hex(VIOLET)('💭')} ${chalk.dim(step)}`)
    }
    console.log()

    agentResponse(demoResponses['fetch the top 5 stories on Hacker News'])
    console.log()
    console.log(
        muted(
            '  Recorded example: the stories above are not today’s front page, and no timing or token figures are shown because no model ran.'
        )
    )
    console.log()
}

/**
 * Whether the project in `cwd` already depends on the framework, so the demo
 * footer can skip the install line (exported for tests).
 *
 * @param cwd - Directory whose `package.json` is read.
 */
export function projectHasReactiveAgents(cwd: string): boolean {
    try {
        const pkg = JSON.parse(
            readFileSync(join(cwd, 'package.json'), 'utf8')
        ) as {
            dependencies?: Record<string, string>
            devDependencies?: Record<string, string>
        }
        const deps = { ...pkg.dependencies, ...pkg.devDependencies }
        return 'reactive-agents' in deps || '@reactive-agents/runtime' in deps
    } catch {
        return false
    }
}

const HELP = `
  Usage: rax demo

  Run one demo task: an agent fetches the top Hacker News stories and
  summarizes them.

  With a local Ollama running, the demo calls it live (qwen3:4b when pulled,
  else the smallest pulled model; on a terminal you can pick one). Else a
  provider key (ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY) runs it live.
  With neither, it prints a recorded example, labelled as such, and calls no
  model.

  Options:
    --help, -h         Show this help

  Example:
    rax demo
`.trimEnd()

export async function runDemo(argv: string[]): Promise<void> {
    // Help returns before provider detection: without this guard
    // `rax demo --help` ran the demo, a live model call when a key is set.
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log(HELP)
        return
    }

    banner(
        'Reactive Agents — Live Demo',
        'The open-source agent framework built for control, not magic.'
    )
    console.log()

    const detected = await detectProvider()
    if (detected) {
        await runLiveDemo(detected)
    } else {
        runReplayDemo()
    }

    divider()
    console.log()
    console.log(chalk.hex(VIOLET).bold('🚀 Liked what you saw?'))
    console.log()
    // Inside a project that already has the framework, the install line is noise.
    if (!projectHasReactiveAgents(process.cwd())) {
        console.log(kv('Install', chalk.hex(CYAN)(installCommand(detectPackageManager(), 'reactive-agents'))))
    }
    console.log(kv('Scaffold', chalk.hex(CYAN)('rax init my-agent')))
    console.log(kv('Keyless run', chalk.hex(CYAN)('rax run "Say hello" --provider test')))
    console.log(kv('Docs', muted('https://docs.reactiveagents.dev/')))
    console.log(
        kv(
            'GitHub',
            muted('https://github.com/tylerjrbuell/reactive-agents-ts')
        )
    )
    console.log()
}
