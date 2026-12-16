// File: src/reliability-matrix/cli.ts
//
// `bun run --cwd packages/benchmarks bench:matrix [flags]`
//
// Probes each model, runs the reachable ones through the six feature tasks, merges
// the result into the committed receipt and regenerates the docs page from it.
// Nothing is estimated: a model that cannot be reached is recorded `pending`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { checkModelAvailability, executeLiveTask } from "./executor.js";
import { renderReliabilityMatrixDocsPage } from "./render.js";
import { DEFAULT_REFRESH_COMMAND, decodeReceipt, encodeReceipt, mergeReceipts, runReliabilityMatrix } from "./runner.js";
import {
  ContextTierSchema,
  DEFAULT_MATRIX_MODELS,
  FEATURE_IDS,
  ReliabilityMatrixError,
  type ContextTier,
  type FeatureId,
  type ReliabilityModelSpec,
} from "./types.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Committed receipt: the single source the docs page is generated from. */
export const DEFAULT_RECEIPT_PATH = resolve(PACKAGE_ROOT, "results", "reliability-matrix.json");
/** Generated docs page. */
export const DEFAULT_DOCS_PATH = resolve(
  PACKAGE_ROOT,
  "..",
  "..",
  "apps",
  "docs",
  "src",
  "content",
  "docs",
  "guides",
  "model-reliability-matrix.md",
);

/** Default sample size per cell. */
export const DEFAULT_RUNS = 3;
/** Default wall-clock cap for one run. */
export const DEFAULT_TIMEOUT_MS = 180_000;

/** Parsed `bench:matrix` flags. */
export interface MatrixArgs {
  /** Model ids; `undefined` means every default model. */
  readonly models: readonly string[] | undefined;
  /** Feature ids; `undefined` means all six. */
  readonly features: readonly FeatureId[] | undefined;
  readonly runs: number;
  readonly out: string;
  readonly docsOut: string;
  readonly timeoutMs: number;
  readonly traceDir: string | undefined;
  /** Context-profile tier forced for every run; `undefined` keeps the tier detected per model. */
  readonly contextTier: ContextTier | undefined;
  readonly dryRun: boolean;
}

const bad = (message: string): ReliabilityMatrixError => new ReliabilityMatrixError({ message });

const positiveInt = (flag: string, raw: string | undefined): Effect.Effect<number, ReliabilityMatrixError> => {
  const n = Number(raw);
  return raw !== undefined && Number.isInteger(n) && n >= 1
    ? Effect.succeed(n)
    : Effect.fail(bad(`${flag} needs a positive integer, got ${JSON.stringify(raw)}`));
};

const splitList = (raw: string): string[] =>
  raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** Parse `bench:matrix` argv. Fails with {@link ReliabilityMatrixError} on a bad flag or value. */
export const parseMatrixArgs = (argv: readonly string[]): Effect.Effect<MatrixArgs, ReliabilityMatrixError> =>
  Effect.gen(function* () {
    let models: string[] | undefined;
    let features: FeatureId[] | undefined;
    let runs = DEFAULT_RUNS;
    let out = DEFAULT_RECEIPT_PATH;
    let docsOut = DEFAULT_DOCS_PATH;
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    let traceDir: string | undefined;
    let contextTier: ContextTier | undefined;
    let dryRun = false;

    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i];
      const value = argv[i + 1];
      switch (flag) {
        case "--models":
          if (value === undefined) return yield* Effect.fail(bad("--models needs a comma-separated list"));
          models = splitList(value);
          if (models.length === 0) return yield* Effect.fail(bad("--models needs at least one model id"));
          i++;
          break;
        case "--features": {
          if (value === undefined) return yield* Effect.fail(bad("--features needs a comma-separated list"));
          const ids = splitList(value);
          const unknown = ids.filter((id) => !(FEATURE_IDS as readonly string[]).includes(id));
          if (unknown.length > 0) {
            return yield* Effect.fail(bad(`unknown feature ${unknown.join(", ")}; known: ${FEATURE_IDS.join(", ")}`));
          }
          features = ids as FeatureId[];
          i++;
          break;
        }
        case "--runs":
          runs = yield* positiveInt("--runs", value);
          i++;
          break;
        case "--timeout-ms":
          timeoutMs = yield* positiveInt("--timeout-ms", value);
          i++;
          break;
        case "--context-tier": {
          const tiers: readonly string[] = ContextTierSchema.literals;
          if (value === undefined || !tiers.includes(value)) {
            return yield* Effect.fail(bad(`--context-tier needs one of ${tiers.join(", ")}, got ${JSON.stringify(value)}`));
          }
          contextTier = value as ContextTier;
          i++;
          break;
        }
        case "--out":
          if (value === undefined) return yield* Effect.fail(bad("--out needs a path"));
          out = value;
          i++;
          break;
        case "--docs-out":
          if (value === undefined) return yield* Effect.fail(bad("--docs-out needs a path"));
          docsOut = value;
          i++;
          break;
        case "--trace-dir":
          if (value === undefined) return yield* Effect.fail(bad("--trace-dir needs a path"));
          traceDir = value;
          i++;
          break;
        case "--dry-run":
          dryRun = true;
          break;
        default:
          return yield* Effect.fail(bad(`unknown flag ${String(flag)}`));
      }
    }
    return { models, features, runs, out, docsOut, timeoutMs, traceDir, contextTier, dryRun };
  });

/**
 * Resolve model ids to specs. A default-table id keeps its provider and tier;
 * `provider/model` names a hosted model explicitly; any other id is an Ollama model.
 */
export const resolveModelSpecs = (ids: readonly string[] | undefined): readonly ReliabilityModelSpec[] => {
  if (ids === undefined) return DEFAULT_MATRIX_MODELS;
  return ids.map((id): ReliabilityModelSpec => {
    const known = DEFAULT_MATRIX_MODELS.find((m) => m.id === id);
    if (known !== undefined) return known;
    const slash = id.indexOf("/");
    if (slash > 0) {
      return { id, provider: id.slice(0, slash), model: id.slice(slash + 1), tier: "frontier" };
    }
    return { id, provider: "ollama", model: id, tier: "local" };
  });
};

const gitShortSha = (): string => {
  const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: PACKAGE_ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "unknown";
};

/** True when the working tree has uncommitted changes; `undefined` when git cannot say. */
const gitIsDirty = (): boolean | undefined => {
  const r = spawnSync("git", ["status", "--porcelain"], { cwd: PACKAGE_ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() !== "" : undefined;
};

const frameworkVersion =(): string => {
  const pkg: unknown = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, "package.json"), "utf8"));
  const v = typeof pkg === "object" && pkg !== null ? (pkg as Record<string, unknown>)["version"] : undefined;
  return typeof v === "string" ? v : "unknown";
};

const writeText = (path: string, text: string): Effect.Effect<void, ReliabilityMatrixError> =>
  Effect.try({
    try: () => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    },
    catch: (e) => bad(`could not write ${path}: ${String(e)}`),
  });

/** The `bench:matrix` program: probe, run, merge into the committed receipt, regenerate the docs page. */
export const main = (argv: readonly string[]): Effect.Effect<void, ReliabilityMatrixError> =>
  Effect.gen(function* () {
    const args = yield* parseMatrixArgs(argv);
    const models = resolveModelSpecs(args.models);
    const now = new Date();
    const dirty = gitIsDirty();
    const options = {
      ...(dirty !== undefined ? { gitDirty: dirty } : {}),
      models,
      ...(args.contextTier !== undefined ? { contextTier: args.contextTier } : {}),
      ...(args.features !== undefined ? { features: args.features } : {}),
      runsPerCell: args.runs,
      gitSha: gitShortSha(),
      frameworkVersion: frameworkVersion(),
      date: now.toISOString().slice(0, 10),
      generatedAt: now.toISOString(),
      refreshCommand: `${DEFAULT_REFRESH_COMMAND} --runs ${args.runs}${args.contextTier !== undefined ? ` --context-tier ${args.contextTier}` : ""}`,
      checkAvailability: (m: ReliabilityModelSpec) => checkModelAvailability(m),
      executeTask: (m: ReliabilityModelSpec, task: Parameters<typeof executeLiveTask>[1], runIndex: number) =>
        executeLiveTask(m, task, runIndex, {
          timeoutMs: args.timeoutMs,
          ...(args.contextTier !== undefined ? { contextTier: args.contextTier } : {}),
          ...(args.traceDir !== undefined ? { traceDir: args.traceDir } : {}),
        }),
      onCell: (cell: { modelId: string; featureId: string; status: string; passed: number; total: number; pendingReason?: string | undefined }) =>
        console.log(
          `${cell.modelId} / ${cell.featureId}: ${cell.status === "measured" ? `${cell.passed}/${cell.total}` : `${cell.status} (${cell.pendingReason ?? ""})`}`,
        ),
    };

    if (args.dryRun) {
      console.log(`bench:matrix dry run: ${args.runs} runs per cell, ${models.length} models`);
      for (const m of models) {
        const a = yield* checkModelAvailability(m);
        console.log(`  ${m.id} (${m.provider}, ${m.tier}): ${a.available ? "available" : `pending: ${a.reason ?? ""}`}`);
      }
      console.log(`  features: ${(args.features ?? FEATURE_IDS).join(", ")}`);
      console.log("  nothing was run or written");
      return;
    }

    const fresh = yield* runReliabilityMatrix(options);
    const merged = existsSync(args.out)
      ? mergeReceipts(yield* decodeReceipt(readFileSync(args.out, "utf8")), fresh)
      : fresh;
    yield* writeText(args.out, yield* encodeReceipt(merged));
    yield* writeText(args.docsOut, renderReliabilityMatrixDocsPage(merged));
    console.log(`wrote ${args.out}\nwrote ${args.docsOut}`);
  });

if (import.meta.main) {
  Effect.runPromise(main(process.argv.slice(2))).catch((e: unknown) => {
    console.error(typeof e === "object" && e !== null && "_tag" in e && "message" in e ? String(e.message) : String(e));
    process.exitCode = 1;
  });
}
