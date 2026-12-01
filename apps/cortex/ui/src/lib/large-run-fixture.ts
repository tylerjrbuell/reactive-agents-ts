// apps/cortex/ui/src/lib/large-run-fixture.ts
/**
 * A deterministic, realistic long run as live-bus messages (the shape `run-store`
 * holds in `events`): many loops, multi-thousand-token system prompts that drift a
 * little per call, a message thread that grows each loop, tool runs with real-size
 * results, harness signals and guards. Used by the scroll-performance regression
 * budget tests and the view-model benchmarks; never shipped to the browser.
 */
import { DEFAULT_VITALS, type CortexLiveMsg, type RunState } from "./stores/run-store.js";

/** A run state holding `events`, as the run store would after hydrating them. */
export function runStateOf(events: CortexLiveMsg[]): RunState {
  return { runId: "run-large", agentId: "agent-large", status: "completed", vitals: DEFAULT_VITALS, events, debrief: null, isChat: false, streamText: "", errorMessage: null, structuredObject: null, structuredError: null, structuredReport: null, launchParams: null };
}

export interface LargeRunOptions {
  /** Kernel loops (one main LLM call each). Default 30. */
  readonly loops?: number;
  /** Tool runs per loop. Default 8 (so ~20 timeline rows per loop). */
  readonly toolsPerLoop?: number;
  /** System prompt size in characters (multi-thousand tokens). Default 16000. */
  readonly promptChars?: number;
}

const para = (n: number, salt: number): string => {
  const base = "The agent reads the task, plans the next step, calls a tool and checks the observation before it answers. ";
  let s = "";
  let i = 0;
  while (s.length < n) s += `${base}${(salt + i++) % 97} `;
  return s.slice(0, n);
};

/** The synthetic run: `loops` x (1 call + `toolsPerLoop` tool runs + reasoning, guard, signal rows). */
export function largeRun(opts: LargeRunOptions = {}): CortexLiveMsg[] {
  const loops = opts.loops ?? 30;
  const tools = opts.toolsPerLoop ?? 8;
  const promptChars = opts.promptChars ?? 16000;
  const out: CortexLiveMsg[] = [];
  let ts = 1_700_000_000_000;
  const push = (type: string, payload: Record<string, unknown>): void => {
    ts += 40;
    out.push({ v: 1, runId: "run-large", agentId: "agent-large", source: "eventbus", type, ts, payload: { taskId: "run-large", timestamp: ts, ...payload } });
  };
  const thread: { role: string; content: string }[] = [{ role: "user", content: para(1200, 1) }];
  for (let loop = 1; loop <= loops; loop += 1) {
    push("ReasoningIterationProgress", { iteration: loop, strategy: "reactive", maxIterations: loops, toolsThisStep: [] });
    push("ToolSurfaceResolvedEmitted", { iteration: loop, visible: ["web-search", "file-read", "recall", "find"], callable: ["web-search", "file-read"], reasons: [{ tool: "recall", reason: "hidden: no key" }] });
    push("HarnessSignalInjectedEmitted", { iteration: loop, signalKind: "nudge", origin: "think-guards.ts:1", contentPreview: `use tool ${loop}`, contentLen: 40, signalId: `sig-${loop}` });
    push("LLMExchangeEmitted", {
      iteration: loop,
      provider: "anthropic",
      model: "claude-sonnet",
      requestKind: "complete",
      purpose: "think",
      systemPrompt: `${para(promptChars - 20, 7)}\nloop-marker ${loop}`,
      systemPromptTruncated: false,
      messages: thread.map((m) => ({ ...m })),
      toolSchemaNames: ["web-search", "file-read", "recall", "find", "shell-execute", "brief", "pulse"].slice(0, 4 + (loop % 4)),
      temperature: 0.2,
      maxTokens: 4096,
      response: { content: para(1500, loop), toolCalls: [{ name: "web-search", arguments: { q: `q${loop}` } }], tokensIn: 5000 + loop * 90, tokensOut: 300, cacheReadTokensIn: 4000, durationMs: 1800, costUsd: 0.012, stopReason: "tool_use" },
    });
    push("ReasoningStepCompleted", { thought: para(600, loop), action: JSON.stringify({ tool: "web-search", input: JSON.stringify({ q: `q${loop}` }) }), observation: para(500, loop + 3), messages: thread.slice(-2) });
    for (let t = 0; t < tools; t += 1) {
      push("ToolCallStarted", { iteration: loop, toolName: t % 2 ? "web-search" : "file-read", args: { q: `q${loop}-${t}` } });
      push("ToolCallCompleted", { iteration: loop, toolName: t % 2 ? "web-search" : "file-read", args: { q: `q${loop}-${t}` }, result: para(3000, t + loop), success: true, durationMs: 220 });
    }
    push("GuardFiredEmitted", { iteration: loop, guard: "loop-detect", outcome: "warn", reason: "same tool three times", metadata: {} });
    thread.push({ role: "assistant", content: para(1500, loop) }, { role: "tool", content: para(2500, loop + 5) });
  }
  return out;
}
