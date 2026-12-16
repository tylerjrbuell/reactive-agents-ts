// File: apps/cli/src/commands/eval-ledger.ts
import { Effect } from "effect";
import { formatGateLedger, loadGateLedger } from "@reactive-agents/eval";
import { fail } from "../ui.js";

const DEFAULT_LEDGER_PATH = "wiki/Research/Harness-Reports/improvement-ledger.json";
const LEDGER_USAGE = "Usage: rax eval ledger [--path <improvement-ledger.json>]";

export async function runEvalLedger(args: string[]): Promise<void> {
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  if (args.includes("--help") || args.includes("-h")) {
    console.log(LEDGER_USAGE);
    return;
  }
  const path = get("--path") ?? DEFAULT_LEDGER_PATH;

  // Strict load first: a corrupt or wrong-shape file is an error to report, not an
  // empty ledger to print (benchmarks' own loader would hide it as "no entries").
  const loaded = await Effect.runPromise(Effect.either(loadGateLedger(path)));
  if (loaded._tag === "Left") {
    console.error(fail(loaded.left.message));
    process.exit(1);
  }

  try {
    const benchmarks = await import("@reactive-agents/benchmarks");
    const ledger = await benchmarks.loadLedger(path);
    console.log(benchmarks.formatLedger(ledger));
    return;
  } catch {
    // Published CLI outside the monorepo: use `@reactive-agents/eval`'s C4 ledger.
  }

  console.log(formatGateLedger(loaded.right));
}
