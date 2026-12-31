/**
 * CLI entrypoint for `bun run bench:gauntlet` (Path C Wave 8b Dual-Surface Gauntlet).
 */
import { runGauntlet } from "./runner.js";
import { renderGauntletMarkdown } from "./scorecard.js";
import {
  GauntletError,
  type GauntletOptions,
  type GauntletSurfaceSelection,
  type GauntletTier,
} from "./types.js";

/** Parse `process.argv`-style CLI arguments into {@link GauntletOptions}. */
export function parseGauntletArgs(argv: readonly string[]): GauntletOptions {
  let surface: GauntletSurfaceSelection = "both";
  let tier: GauntletTier = "B";
  let models: string[] | undefined;
  let tasks = "all";
  let outPath: string | undefined;
  let markdownOutPath: string | undefined;
  let traceRoot: string | undefined;
  let allowCloud = false;
  let stopBetweenModels = true;
  let dryRun = false;
  let timeoutMs: number | undefined;

  const nextVal = (flag: string, idx: number): string => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new GauntletError({ message: `Flag ${flag} requires a value.` });
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--surface": {
        const v = nextVal(arg, i);
        i += 1;
        if (v !== "sdk" && v !== "cortex" && v !== "both") {
          throw new GauntletError({ message: `Invalid --surface "${v}". Expected sdk|cortex|both.` });
        }
        surface = v;
        break;
      }
      case "--tier": {
        const v = nextVal(arg, i).toUpperCase();
        i += 1;
        if (v !== "B" && v !== "C") {
          throw new GauntletError({ message: `Invalid --tier "${v}". Expected B|C.` });
        }
        tier = v;
        break;
      }
      case "--models": {
        const v = nextVal(arg, i);
        i += 1;
        models = v
          .split(",")
          .map((m) => m.trim())
          .filter((m) => m.length > 0);
        break;
      }
      case "--tasks": {
        tasks = nextVal(arg, i);
        i += 1;
        break;
      }
      case "--out": {
        outPath = nextVal(arg, i);
        i += 1;
        break;
      }
      case "--markdown-out": {
        markdownOutPath = nextVal(arg, i);
        i += 1;
        break;
      }
      case "--trace-root": {
        traceRoot = nextVal(arg, i);
        i += 1;
        break;
      }
      case "--allow-cloud": {
        allowCloud = true;
        break;
      }
      case "--stop-between-models": {
        stopBetweenModels = true;
        break;
      }
      case "--no-stop-between-models": {
        stopBetweenModels = false;
        break;
      }
      case "--dry-run": {
        dryRun = true;
        break;
      }
      case "--timeout-sec": {
        const raw = nextVal(arg, i);
        i += 1;
        const sec = Number(raw);
        if (!Number.isFinite(sec) || sec <= 0) {
          throw new GauntletError({
            message: `Invalid --timeout-sec "${raw}". Expected positive number.`,
          });
        }
        timeoutMs = Math.round(sec * 1000);
        break;
      }
      default:
        throw new GauntletError({ message: `Unknown gauntlet CLI flag: "${arg}"` });
    }
  }

  return {
    surface,
    tier,
    ...(models !== undefined ? { models } : {}),
    tasks,
    ...(outPath !== undefined ? { outPath } : {}),
    ...(markdownOutPath !== undefined ? { markdownOutPath } : {}),
    ...(traceRoot !== undefined ? { traceRoot } : {}),
    allowCloud,
    stopBetweenModels,
    dryRun,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

if (import.meta.main) {
  const opts = parseGauntletArgs(process.argv.slice(2));
  const report = await runGauntlet(opts);
  process.stdout.write(renderGauntletMarkdown(report));
  if (report.summary.leakedTraces > 0) {
    process.stderr.write(
      `ERROR: ${report.summary.leakedTraces} trace file(s) leaked into host ~/.reactive-agents/traces/: ` +
        `${report.summary.leakedFiles.join(", ")}\n`,
    );
    process.exit(1);
  }
}
