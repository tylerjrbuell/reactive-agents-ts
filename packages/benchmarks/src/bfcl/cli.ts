// File: src/bfcl/cli.ts
//
// `bun run --cwd packages/benchmarks bench:bfcl [flags]`
//
// Verifies SHA-256 checksums of the pinned BFCL v4 subset, runs each requested
// model through the selected categories, grades deterministically, and merges
// the receipt into `packages/benchmarks/results/bfcl-receipt.json`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { DEFAULT_VENDOR_DIR, loadBfclTasks, verifyVendorChecksums } from "./loader.js";
import {
  DEFAULT_BFCL_TIMEOUT_MS,
  decodeBfclReceipt,
  encodeBfclReceipt,
  executeBfclTask,
  mergeBfclReceipts,
  runBfclSuite,
  type BfclModelSpec,
} from "./runner.js";
import { BFCL_CATEGORIES, BfclError, type BfclCategory } from "./types.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Default committed receipt path for BFCL v4 results. */
export const DEFAULT_BFCL_RECEIPT_PATH = resolve(PACKAGE_ROOT, "results", "bfcl-receipt.json");

/** Default local Ollama models for `bench:bfcl`. */
export const DEFAULT_BFCL_MODELS: readonly string[] = ["qwen3:4b", "gemma4:e4b", "qwen3:14b"];

/** Parsed `bench:bfcl` CLI arguments. */
export interface BfclArgs {
  readonly models: readonly string[];
  readonly categories: readonly BfclCategory[] | undefined;
  readonly limitPerCategory: number | undefined;
  readonly timeoutMs: number;
  readonly out: string;
  readonly vendorDir: string;
  readonly verifyOnly: boolean;
  readonly dryRun: boolean;
}

const bad = (message: string): BfclError => new BfclError({ message });

const positiveInt = (flag: string, raw: string | undefined): Effect.Effect<number, BfclError> => {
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

/** Parse `bench:bfcl` argv into validated options. */
export const parseBfclArgs = (argv: readonly string[]): Effect.Effect<BfclArgs, BfclError> =>
  Effect.gen(function* () {
    let models: string[] = [...DEFAULT_BFCL_MODELS];
    let categories: BfclCategory[] | undefined;
    let limitPerCategory: number | undefined;
    let timeoutMs = DEFAULT_BFCL_TIMEOUT_MS;
    let out = DEFAULT_BFCL_RECEIPT_PATH;
    let vendorDir = DEFAULT_VENDOR_DIR;
    let verifyOnly = false;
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
        case "--categories": {
          if (value === undefined) return yield* Effect.fail(bad("--categories needs a comma-separated list"));
          const ids = splitList(value);
          const unknown = ids.filter((id) => !(BFCL_CATEGORIES as readonly string[]).includes(id));
          if (unknown.length > 0) {
            return yield* Effect.fail(
              bad(`unknown category ${unknown.join(", ")}; known: ${BFCL_CATEGORIES.join(", ")}`),
            );
          }
          categories = ids as BfclCategory[];
          i++;
          break;
        }
        case "--limit":
          limitPerCategory = yield* positiveInt("--limit", value);
          i++;
          break;
        case "--timeout-ms":
          timeoutMs = yield* positiveInt("--timeout-ms", value);
          i++;
          break;
        case "--out":
          if (value === undefined) return yield* Effect.fail(bad("--out needs a path"));
          out = value;
          i++;
          break;
        case "--vendor-dir":
          if (value === undefined) return yield* Effect.fail(bad("--vendor-dir needs a path"));
          vendorDir = value;
          i++;
          break;
        case "--verify-checksums":
          verifyOnly = true;
          break;
        case "--dry-run":
          dryRun = true;
          break;
        default:
          return yield* Effect.fail(bad(`unknown flag ${String(flag)}`));
      }
    }

    return { models, categories, limitPerCategory, timeoutMs, out, vendorDir, verifyOnly, dryRun };
  });

/** Resolve a model id string (`provider/model` or Ollama id) to a {@link BfclModelSpec}. */
export const resolveBfclModelSpec = (id: string): BfclModelSpec => {
  const slash = id.indexOf("/");
  if (slash > 0) {
    return { id, provider: id.slice(0, slash), model: id.slice(slash + 1) };
  }
  return { id, provider: "ollama", model: id };
};

const gitShortSha = (): string => {
  const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: PACKAGE_ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "unknown";
};

const gitIsDirty = (): boolean | undefined => {
  const r = spawnSync("git", ["status", "--porcelain"], { cwd: PACKAGE_ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() !== "" : undefined;
};

const frameworkVersion = (): string => {
  const pkg: unknown = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, "package.json"), "utf8"));
  const v = typeof pkg === "object" && pkg !== null ? (pkg as Record<string, unknown>)["version"] : undefined;
  return typeof v === "string" ? v : "unknown";
};

/** Main `bench:bfcl` program. */
export const main = (argv: readonly string[]): Effect.Effect<void, BfclError> =>
  Effect.gen(function* () {
    const args = yield* parseBfclArgs(argv);
    const checksums = yield* verifyVendorChecksums(args.vendorDir);
    if (args.verifyOnly) {
      console.log(`verified ${checksums.verified.length} BFCL v4 vendored files`);
      return;
    }

    const tasks = yield* loadBfclTasks({
      vendorDir: args.vendorDir,
      ...(args.categories !== undefined ? { categories: args.categories } : {}),
      ...(args.limitPerCategory !== undefined ? { limitPerCategory: args.limitPerCategory } : {}),
      verifyChecksums: false,
    });
    const models = args.models.map(resolveBfclModelSpec);

    if (args.dryRun) {
      console.log(`bench:bfcl dry run: ${tasks.length} tasks, ${models.length} models`);
      for (const m of models) console.log(`  model: ${m.id} (${m.provider})`);
      console.log(`  verified files: ${checksums.verified.length}`);
      return;
    }

    const now = new Date();
    const dirty = gitIsDirty();
    const fresh = yield* runBfclSuite({
      models,
      tasks,
      gitSha: gitShortSha(),
      ...(dirty !== undefined ? { gitDirty: dirty } : {}),
      frameworkVersion: frameworkVersion(),
      date: now.toISOString().slice(0, 10),
      generatedAt: now.toISOString(),
      executeTask: (m, t) => executeBfclTask(m, t, { timeoutMs: args.timeoutMs }),
      onTask: (m, r) => {
        console.log(`${m.id} / ${r.taskId}: ${r.passed ? "PASS" : "FAIL"} (${r.durationMs}ms) — ${r.reason}`);
      },
    });

    const merged = existsSync(args.out)
      ? mergeBfclReceipts(yield* decodeBfclReceipt(readFileSync(args.out, "utf8")), fresh)
      : fresh;
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, yield* encodeBfclReceipt(merged), "utf8");
    console.log(`wrote ${args.out}`);
    for (const m of fresh.models) {
      const pct = (m.passRate * 100).toFixed(1);
      console.log(`summary ${m.modelId}: ${m.passed}/${m.total} (${pct}%)`);
    }
  });

if (import.meta.main) {
  Effect.runPromise(main(process.argv.slice(2))).catch((e: unknown) => {
    console.error(typeof e === "object" && e !== null && "_tag" in e && "message" in e ? String(e.message) : String(e));
    process.exitCode = 1;
  });
}
