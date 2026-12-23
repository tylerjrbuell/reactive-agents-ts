/**
 * `rax reflex` (stimulus rules), the deprecated `rax autonomic` alias, and the
 * Cortex-aware `rax bot list`.
 *
 * `list` goes to Cortex `/api/ops` when it is reachable with a token; every
 * other subcommand, and every fallback, runs the existing local file/RunStore path.
 */
import { runAutonomic } from "./autonomic.js";
import { runBot } from "./bot.js";
import { splitRouteFlags, tryCortexOp } from "./cortex-route.js";
import type { CortexOpsIo } from "./cortex-ops.js";

/** Remove `--bot <id>` / `--bot=<id>` from argv and return the id. */
function takeBotFlag(args: readonly string[]): { readonly botId?: string; readonly rest: string[] } {
  let botId: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--bot" && args[i + 1] !== undefined) {
      botId = args[i + 1];
      i += 1;
    } else if (token.startsWith("--bot=")) {
      botId = token.slice("--bot=".length);
    } else {
      rest.push(token);
    }
  }
  return { botId, rest };
}

/** Entry point for `rax reflex`: Cortex-routed `list`, local everything else. */
export async function runReflex(args: string[], io: CortexOpsIo = {}): Promise<void> {
  const { rest } = splitRouteFlags(args);
  if (rest[0] === "list") {
    const { botId, rest: localRest } = takeBotFlag(rest.slice(1));
    const code = await tryCortexOp("reflex.list", botId === undefined ? {} : { autonomicId: botId }, args, io);
    if (code !== undefined) {
      process.exitCode = code;
      return;
    }
    await runAutonomic(["list", ...localRest]);
    return;
  }
  await runAutonomic(rest);
}

/** `rax autonomic`: deprecated alias of `rax reflex`. The notice goes to stderr only. */
export async function runAutonomicAlias(args: string[], io: CortexOpsIo = {}): Promise<void> {
  console.error(
    "rax autonomic is deprecated: use 'rax reflex' for stimulus rules, or 'rax bot' / 'rax cortex autonomic' for persistent bots.",
  );
  await runReflex(args, io);
}

/** `rax bot`: Cortex-routed `list` (autonomic.list), local everything else. */
export async function runBotUnified(args: string[], io: CortexOpsIo = {}): Promise<void> {
  const { rest } = splitRouteFlags(args);
  if (rest[0] === "list") {
    const code = await tryCortexOp("autonomic.list", {}, args, io);
    if (code !== undefined) {
      process.exitCode = code;
      return;
    }
  }
  await runBot(rest);
}
