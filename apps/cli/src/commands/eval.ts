import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Effect, Layer } from "effect";
import {
  EvalService,
  EvalServiceLive,
  DatasetService,
  DatasetServiceLive,
  JudgeLLMService,
  BenchmarkError,
  type EvalRun,
  type SuiteAgentRunner,
} from "@reactive-agents/eval";
import {
  TestLLMServiceLayer,
  createLLMProviderLayer,
  LLMService,
} from "@reactive-agents/llm-provider";
import { section, success, fail, kv, spinner, muted, formatCost } from "../ui.js";
import { VALID_PROVIDERS, isValidProvider, providerList, type Provider } from "../providers.js";
import { runEvalGate } from "./eval-gate.js";
import { runEvalLedger } from "./eval-ledger.js";

const USAGE =
  "Usage:\n" +
  `  rax eval run --suite <path> [--provider ${providerList("|")}] [--agent <name>] [--output <EvalRun.json>]\n` +
  "  rax eval gate --baseline <EvalRun.json> --candidate <EvalRun.json> [--metric <dim>] [--min-lift <pp>] [--max-tok <pct>] [--max-regression <pp>] [--strict] [--json]\n" +
  `  rax eval gate --suite <path> --baseline <EvalRun.json> [--provider ${providerList("|")}] [--agent <name>] [--strict] [--json]\n` +
  "  rax eval gate --report <Report.json> --baseline <variantId> --candidate <variantId> [--metric|--min-lift|--max-tok|--min-tiers|--min-runs|--token-leg|--strict|--json]\n" +
  "  rax eval ledger [--path <improvement-ledger.json>]";

/** What `rax eval run` was asked to do. */
export interface EvalRunRequest {
  readonly suitePath: string;
  readonly provider: Provider;
  readonly agentConfig: string;
  readonly outputPath?: string;
}

/**
 * Pure argument validation for `rax eval run` (`args[0]` is `run`). Throws
 * with a message for the command wrapper to print. An unknown `--provider`
 * is an error: it used to be cast unchecked and ran on the test provider
 * while the summary printed the name the user typed.
 */
export function parseEvalRunArgs(args: readonly string[]): EvalRunRequest {
  let suitePath: string | undefined;
  let provider: Provider = "test";
  let agentConfig = "default";
  let outputPath: string | undefined;

  for (let i = 1; i < args.length; i++) {
    const value = args[i + 1];
    if (args[i] === "--suite" && value) {
      suitePath = value;
      i++;
    } else if (args[i] === "--provider" && value) {
      if (!isValidProvider(value)) {
        throw new Error(`Invalid provider: ${value}. Valid options: ${VALID_PROVIDERS.join(", ")}`);
      }
      provider = value;
      i++;
    } else if (args[i] === "--agent" && value) {
      agentConfig = value;
      i++;
    } else if (args[i] === "--output" && value) {
      outputPath = value;
      i++;
    }
  }

  if (!suitePath) throw new Error(USAGE);
  return {
    suitePath,
    provider,
    agentConfig,
    ...(outputPath !== undefined ? { outputPath } : {}),
  };
}

export async function runEval(args: string[]): Promise<void> {
  // Help prints the usage to stdout and returns before any subcommand runs;
  // it used to print the same text as an error and exit 1.
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`${USAGE}\n\nExample:\n  rax eval run --suite ./my-suite.json --provider test`);
    return;
  }

  const subcommand = args[0];
  if (subcommand === "gate") {
    return runEvalGate(args);
  }
  if (subcommand === "ledger") {
    return runEvalLedger(args);
  }
  if (subcommand !== "run") {
    console.error(fail(USAGE));
    process.exit(1);
  }

  let request: EvalRunRequest;
  try {
    request = parseEvalRunArgs(args);
  } catch (error) {
    console.error(fail(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
  const { suitePath, provider, agentConfig, outputPath } = request;

  // SUT layer — runs the agent under test.
  const llmLayer = buildLLMLayer(provider);
  // Judge layer — wired separately per Rule 4 (frozen judge isolation).
  // For the v0.10 CLI we route the judge through the same provider as the
  // SUT (single-binary CLI constraint); the Tag distinction still keeps
  // the code path isolated, and the runtime guard in runSuite will reject
  // identical judge.model === sutModel pairings supplied via config.
  const judgeLayer = buildJudgeLayer(provider);
  const evalLayer = EvalServiceLive.pipe(Layer.provide(judgeLayer));
  const fullLayer = Layer.mergeAll(evalLayer, DatasetServiceLive, llmLayer);

  const suite = suitePath;
  const program = Effect.gen(function* () {
    const ds = yield* DatasetService;
    const evalService = yield* EvalService;
    const sutLLM = yield* LLMService;
    let unpricedCalls = 0;

    // SuiteAgentRunner — runs the SUT for each case via LLMService.
    // Stays in the SUT code path; never touches JudgeLLMService.
    const agentRunner: SuiteAgentRunner = (input) =>
      Effect.gen(function* () {
        const start = Date.now();
        const response = yield* sutLLM
          .complete({
            messages: [{ role: "user", content: input }],
            temperature: 0.0,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new BenchmarkError({
                  message: `SUT failed for input "${input.slice(0, 60)}...": ${String(err)}`,
                  suiteId: "cli",
                }),
            ),
          );
        // Absent estimatedCost = the model has no known price: count it so
        // the summary shows the total as a lower bound, not as exact.
        if (response.usage.estimatedCost === undefined) unpricedCalls += 1;
        return {
          actualOutput: response.content,
          metrics: {
            latencyMs: Date.now() - start,
            costUsd: response.usage.estimatedCost ?? 0,
            tokensUsed: response.usage.totalTokens ?? 0,
            stepsExecuted: 1,
          },
        };
      });

    const loadSpin = spinner(`Loading suite: ${suite}`);
    const evalSuite = yield* ds.loadSuite(suite);
    loadSpin.succeed(`Suite loaded: ${evalSuite.name}`);

    console.log(kv("Cases", String(evalSuite.cases.length)));
    console.log(kv("Dimensions", evalSuite.dimensions.join(", ")));
    console.log(kv("Provider", provider));
    console.log(kv("Agent", agentConfig));

    const runSpin = spinner(`Running ${evalSuite.cases.length} eval cases...`);
    const run = yield* evalService.runSuite(evalSuite, agentConfig, agentRunner);
    runSpin.succeed("Eval complete");

    if (outputPath !== undefined) {
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(dirname(outputPath), { recursive: true });
          await writeFile(outputPath, JSON.stringify(run, null, 2), "utf8");
        },
        catch: (err) =>
          new BenchmarkError({
            message: `Failed to write eval run output to ${outputPath}: ${String(err)}`,
            suiteId: evalSuite.id,
          }),
      });
      console.log(kv("Saved", outputPath));
    }

    const s = run.summary;

    console.log(section("Summary"));
    console.log(kv("Pass", `${s.passed}/${s.totalCases}`));
    console.log(kv("Avg Score", `${(s.avgScore * 100).toFixed(1)}%`));
    console.log(kv("Cost", formatCost({ usd: s.totalCostUsd, complete: unpricedCalls === 0 }, 5)));

    console.log(section("Dimension Scores"));
    for (const [dim, avg] of Object.entries(s.dimensionAverages)) {
      const bar = "█".repeat(Math.round(avg * 20)).padEnd(20, "░");
      const pct = `${(avg * 100).toFixed(1)}%`;
      console.log(`  ${dim.padEnd(16)} ${muted(bar)} ${pct}`);
    }

    console.log(section("Case Results"));
    for (const r of run.results) {
      const score = `${(r.overallScore * 100).toFixed(1)}%`;
      const label = r.caseId.padEnd(24);
      console.log(
        r.passed ? success(`${label} ${score}`) : fail(`${label} ${score}`),
      );
    }

    if (s.failed > 0) {
      console.log(`\n${fail(`${s.failed} case(s) failed.`)}`);
      process.exit(1);
    } else {
      console.log(`\n${success("All cases passed.")}`);
    }
  });

  try {
    await Effect.runPromise(program.pipe(Effect.provide(fullLayer)) as Effect.Effect<void, any, never>);
  } catch (err) {
    console.error(fail(`Eval error: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  }
}

/**
 * Execute an eval suite headlessly (no terminal spinners/logs) for BYO live
 * gating (`rax eval gate --suite <path> --baseline <file>`). Keeps SUT and
 * judge layers isolated via separate `LLMService` / `JudgeLLMService` Tags.
 */
export async function executeEvalSuiteHeadless(params: {
  readonly suitePath: string;
  readonly provider: Provider;
  readonly agentConfig: string;
}): Promise<EvalRun> {
  const llmLayer = buildLLMLayer(params.provider);
  const judgeLayer = buildJudgeLayer(params.provider);
  const evalLayer = EvalServiceLive.pipe(Layer.provide(judgeLayer));
  const fullLayer = Layer.mergeAll(evalLayer, DatasetServiceLive, llmLayer);

  const program = Effect.gen(function* () {
    const ds = yield* DatasetService;
    const evalService = yield* EvalService;
    const sutLLM = yield* LLMService;

    const agentRunner: SuiteAgentRunner = (input) =>
      Effect.gen(function* () {
        const start = Date.now();
        const response = yield* sutLLM
          .complete({
            messages: [{ role: "user", content: input }],
            temperature: 0.0,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new BenchmarkError({
                  message: `SUT failed for input "${input.slice(0, 60)}...": ${String(err)}`,
                  suiteId: "cli",
                }),
            ),
          );
        return {
          actualOutput: response.content,
          metrics: {
            latencyMs: Date.now() - start,
            costUsd: response.usage.estimatedCost ?? 0,
            tokensUsed: response.usage.totalTokens ?? 0,
            stepsExecuted: 1,
          },
        };
      });

    const evalSuite = yield* ds.loadSuite(params.suitePath);
    return yield* evalService.runSuite(evalSuite, params.agentConfig, agentRunner);
  });

  return Effect.runPromise(
    program.pipe(Effect.provide(fullLayer)) as Effect.Effect<EvalRun, unknown, never>,
  );
}

/**
 * The LLM layer for a provider. `test` answers every call with "0.8" (a
 * score the judge can parse); every other provider is the framework's own
 * layer, configured from the environment. The old switch knew only anthropic
 * and openai and sent every other name to the test layer.
 */
export function buildLLMLayer(provider: Provider) {
  return provider === "test"
    ? TestLLMServiceLayer([{ text: "0.8" }])
    : createLLMProviderLayer(provider);
}

/**
 * Build the JudgeLLMService layer. For the v0.10 CLI this delegates to the
 * same underlying provider as the SUT but routes through the distinct
 * `JudgeLLMService` Tag — that's enough to satisfy Rule-4 code-path
 * isolation. Runtime guard in `runSuite` still rejects identical
 * `judge.model === sutModel` pairings declared in `config.judge`.
 */
function buildJudgeLayer(provider: Provider) {
  // Re-use the same provider implementation by binding it through the judge
  // Tag. Effect resolves Tags by identity, so even though the underlying
  // service is the same instance, judge calls go through `JudgeLLMService`
  // and SUT calls go through `LLMService`.
  const llmLayer = buildLLMLayer(provider);
  return Layer.effect(
    JudgeLLMService,
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return { complete: llm.complete };
    }),
  ).pipe(Layer.provide(llmLayer));
}
