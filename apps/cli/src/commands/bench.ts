// File: apps/cli/src/commands/bench.ts
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { info } from "../ui.js";

const HELP = `
  Usage: rax bench [options]

  Run the benchmark suite against an LLM provider. Repo checkout only: it
  needs @reactive-agents/benchmarks, which is not published to npm.

  Options:
    --provider <name>   anthropic | openai | gemini | groq | xai | ollama | litellm | test (default: test)
    --model <id>        Model to benchmark
    --tier <list>       Comma-separated task tiers
    --timeout <sec>     Per-task timeout in seconds
    --session <id>      Run a named session instead: regression-gate | real-world-full |
                        local-models | competitor-comparison | frontier-spot-check
    --log-level <lvl>   silent | progress | verbose (default: progress)
    --output <path>     Write the JSON report to a file
    --help, -h          Show this help

  Example:
    rax bench --provider test --output bench-report.json
`.trimEnd();

export async function runBench(argv: string[]) {
  // Help returns before the benchmarks package loads: without this guard
  // `rax bench --help` started a benchmark run.
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return;
  }

  const getArg = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
  };

  let benchmarks: typeof import("@reactive-agents/benchmarks");
  try {
    benchmarks = await import("@reactive-agents/benchmarks");
  } catch {
    console.error("rax bench requires @reactive-agents/benchmarks, which is only available inside the reactive-agents-ts repo.");
    process.exit(1);
  }

  const sessionId = getArg("--session");
  const logLevel = (getArg("--log-level") ?? "progress") as "silent" | "progress" | "verbose";
  const output = getArg("--output");

  let report: any;

  if (sessionId) {
    // V2 API: Run a session
    const { runSession, regressionGateSession, realWorldFullSession, localModelsSession, competitorComparisonSession, frontierSpotCheckSession } = benchmarks;
    const sessions: Record<string, any> = {
      "regression-gate": regressionGateSession,
      "real-world-full": realWorldFullSession,
      "local-models": localModelsSession,
      "competitor-comparison": competitorComparisonSession,
      "frontier-spot-check": frontierSpotCheckSession,
    };

    const session = sessions[sessionId];
    if (!session) {
      console.error(`Unknown session: ${sessionId}`);
      console.error(`Available: ${Object.keys(sessions).join(", ")}`);
      process.exit(1);
    }

    // Auto-detect local-only sessions and set judge to use local models
    const isLocalOnlySession = session.models?.every((m: any) => m.provider === "ollama");
    if (isLocalOnlySession && !process.env.BENCH_JUDGE_PROVIDER) {
      process.env.BENCH_JUDGE_PROVIDER = "ollama";
      const defaultLocalModel = session.models?.[0]?.model ?? "cogito:14b";
      process.env.BENCH_JUDGE_MODEL = defaultLocalModel;
    }

    report = await runSession({ ...session, logLevel }, output);
  } else {
    // V1 API: Run benchmarks with provider/model
    const { runBenchmarks } = benchmarks;
    const provider = (getArg("--provider") ?? "test") as
      | "anthropic" | "openai" | "gemini" | "groq" | "xai" | "ollama" | "litellm" | "test";
    const model = getArg("--model");
    const tierArg = getArg("--tier");
    const tiers = tierArg ? (tierArg.split(",") as any[]) : undefined;
    const timeoutArg = getArg("--timeout");
    const timeoutMs = timeoutArg ? parseInt(timeoutArg, 10) * 1000 : undefined;

    report = await runBenchmarks({ provider, model, tiers, timeoutMs, logLevel });
  }

  if (output) {
    // Bun.write created parent dirs; keep that on Node.
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(report, null, 2));
    console.log(info(`Report saved to ${output}`));
  }
}
