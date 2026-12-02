import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import { errorMessage } from "@reactive-agents/core"
import type { CompetitorRunner, TaskRunResult } from "./types.js"
import type { BenchmarkTask, ModelVariant } from "../types.js"
import { envSeed } from "../seed.js"

/**
 * Plain tool-loop baseline: the loop a developer writes by hand against
 * Ollama's native `/api/chat` with no framework. One user message, the tools,
 * call the model, run any tool calls, append the results, repeat until the
 * model answers without a tool call or `task.maxIterations` model calls pass.
 * No system prompt, no guards, no retries, no healing.
 *
 * Parity with the RA arm is deliberate, so the harness is the only difference:
 * - prompt: the byte-identical prompt the RA cell sends (`resolveBenchPrompt`);
 * - tools: RA's own `file-read` / `file-write` names, descriptions and params;
 * - sampling: `temperature` 0.3 and `num_ctx` 32768 (what the RA arm sends for
 *   the static-table local models), no `think` param (server default, as RA);
 * - iteration cap: `task.maxIterations` (the RA arm's cap).
 * The Vercel AI SDK runner cannot give this parity on Ollama: the OpenAI-compatible
 * endpoint ignores `num_ctx`, so it runs at the server default context (4096).
 */
export const PLAIN_LOOP_OPTIONS = { temperature: 0.3, num_ctx: 32_768 } as const

/**
 * Request options for one plain-loop call: {@link PLAIN_LOOP_OPTIONS} plus the
 * run's decoding seed when a seeded bench run set one (`--seed`, seed.ts), the
 * same seed the RA arm's provider reads. Unseeded: no `seed` key, as before.
 */
export function plainLoopOptions(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, number> {
  const seed = envSeed(env)
  return seed === undefined ? { ...PLAIN_LOOP_OPTIONS } : { ...PLAIN_LOOP_OPTIONS, seed }
}

/** Tool names the plain loop exposes (printed per arm in reports). */
export const PLAIN_LOOP_TOOLS = ["file-read", "file-write"] as const

type OllamaToolCall = { readonly function: { readonly name: string; readonly arguments: Record<string, unknown> } }
type OllamaMessage = {
  readonly role: "user" | "assistant" | "tool"
  readonly content: string
  readonly tool_calls?: ReadonlyArray<OllamaToolCall>
  readonly tool_name?: string
}
type OllamaChatResponse = {
  readonly message?: { readonly content?: string; readonly tool_calls?: ReadonlyArray<OllamaToolCall> }
  readonly prompt_eval_count?: number
  readonly eval_count?: number
  readonly error?: string
}

const OLLAMA_URL = process.env["OLLAMA_HOST_URL"] ?? "http://localhost:11434"

/** Resolve a model-supplied path under the cell root; null if it escapes the root. */
function underRoot(root: string, p: unknown): string | null {
  if (typeof p !== "string" || p.length === 0) return null
  const abs = isAbsolute(p) ? resolve(p) : resolve(root, p)
  const rel = relative(root, abs)
  return rel.startsWith("..") || isAbsolute(rel) ? null : abs
}

/** Execute one tool call with plain fs; errors come back as text, as a hand-rolled loop would do. */
export function runPlainTool(root: string, name: string, args: Record<string, unknown>): string {
  try {
    if (name === "file-read") {
      const abs = underRoot(root, args["path"])
      if (!abs) return `Error: path missing or outside the working directory: ${String(args["path"])}`
      if (!existsSync(abs)) return `Error: file not found: ${String(args["path"])}`
      if (statSync(abs).isDirectory()) return readdirSync(abs).join("\n")
      return readFileSync(abs, "utf8")
    }
    if (name === "file-write") {
      const abs = underRoot(root, args["path"])
      if (!abs) return `Error: path missing or outside the working directory: ${String(args["path"])}`
      const c = args["content"]
      // The shared file-write description promises JSON values are saved as 2-space JSON.
      const content = typeof c === "string" ? c : JSON.stringify(c, null, 2)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content, "utf8")
      return JSON.stringify({ written: true, path: abs })
    }
    return `Error: unknown tool ${name}`
  } catch (e) {
    return `Error: ${errorMessage(e)}`
  }
}

/** RA's own file tool definitions, in Ollama's native tool schema. */
async function toolSchemas(): Promise<ReadonlyArray<Record<string, unknown>>> {
  const { fileReadTool, fileWriteTool } = await import("@reactive-agents/tools")
  return [fileReadTool, fileWriteTool].map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(t.parameters.map((p) => [p.name, { type: p.type, description: p.description }])),
        required: t.parameters.filter((p) => p.required).map((p) => p.name),
      },
    },
  }))
}

export const ollamaPlainLoopRunner: CompetitorRunner = {
  id: "plain-loop",
  label: "Plain tool loop (Ollama /api/chat)",
  framework: "plain-loop",
  pinnedVersion: "n/a",
  async run(task: BenchmarkTask, model: ModelVariant, tmpDir: string, timeoutMs: number): Promise<TaskRunResult> {
    const start = performance.now()
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), timeoutMs)
    let tokens = 0
    let calls = 0
    const failed = (error: string): TaskRunResult => ({
      output: "", tokensUsed: tokens, billedTokens: tokens, durationMs: performance.now() - start, iterations: calls,
      status: "error", error: abort.signal.aborted ? `timeout after ${timeoutMs}ms` : error,
    })
    try {
      if (model.provider !== "ollama") return failed(`plain-loop: ollama only, got ${model.provider}`)
      const { resolveBenchPrompt } = await import("../run-internal.js")
      const tools = await toolSchemas()
      const messages: OllamaMessage[] = [{ role: "user", content: resolveBenchPrompt(task, tmpDir) }]
      const maxCalls = task.maxIterations ?? 15
      let output = ""
      while (calls < maxCalls) {
        calls++
        const res = await fetch(`${OLLAMA_URL}/api/chat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: model.model, messages, tools, stream: false, options: plainLoopOptions() }),
          signal: abort.signal,
        })
        const body = (await res.json()) as OllamaChatResponse
        if (!res.ok || body.error) return failed(`ollama ${res.status}: ${body.error ?? "chat failed"}`)
        tokens += (body.prompt_eval_count ?? 0) + (body.eval_count ?? 0)
        const content = body.message?.content ?? ""
        const toolCalls = body.message?.tool_calls ?? []
        messages.push({ role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) })
        output = content
        if (toolCalls.length === 0) break
        for (const tc of toolCalls) {
          messages.push({ role: "tool", tool_name: tc.function.name, content: runPlainTool(tmpDir, tc.function.name, tc.function.arguments ?? {}) })
        }
      }
      return { output, tokensUsed: tokens, billedTokens: tokens, durationMs: performance.now() - start, iterations: calls, status: "pass" }
    } catch (e) {
      return failed(errorMessage(e))
    } finally {
      clearTimeout(timer)
    }
  },
}
