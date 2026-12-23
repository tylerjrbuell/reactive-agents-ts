/**
 * `rax reflex` (stimulus rules), the deprecated `rax autonomic` alias, and the
 * Cortex-aware `rax bot list`.
 *
 * `list` goes to Cortex `/api/ops` when it is reachable with a token; every
 * other subcommand, and every fallback, runs the existing local file/RunStore path.
 */
import { runAutonomic, type StimulusCommandName } from "./autonomic.js";
import { runBot } from "./bot.js";
import { box } from "../ui.js";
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

/** Root help for `rax reflex`; `rax autonomic` routes here too, so it names the alias. */
export const HELP_REFLEX = `
  Usage: rax reflex <subcommand> [options]

  Reflex (also called: trigger, automation): a stimulus rule that wakes a bot.
  Manage reflex (stimulus rule) definitions and inspect StimulusPipeline /
  WaitService run history on the C1 RunStore.

  Subcommands:
    trigger-options   Show supported combinators, outcomes, and wait statuses
    create <ruleId>   Create a validated trigger definition (--propose for DecisionGate)
    list              List and validate saved reflex trigger definitions
    runs              Inspect StimulusEvaluated evaluations and DurableWait entries

  Options:
    --help, -h        Show this help

  Example:
    rax reflex trigger-options --json
    rax reflex create pr-review --event github.pr.opened --dedupe-ttl 10m
    rax reflex runs --rule pr-review --since 24h

  Note: 'rax autonomic' is a deprecated alias of 'rax reflex'.
`.trimEnd();

/** Entry point for `rax reflex`: Cortex-routed `list`, local everything else. */
export async function runReflex(
  args: string[],
  io: CortexOpsIo = {},
  cmd: StimulusCommandName = "reflex",
): Promise<void> {
  const { rest } = splitRouteFlags(args);
  if (rest.length === 0 || rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help") {
    box(HELP_REFLEX, { title: " rax reflex " });
    return;
  }
  if (rest[0] === "list") {
    const { botId, rest: localRest } = takeBotFlag(rest.slice(1));
    const code = await tryCortexOp("reflex.list", botId === undefined ? {} : { autonomicId: botId }, args, io);
    if (code !== undefined) {
      process.exitCode = code;
      return;
    }
    await runAutonomic(["list", ...localRest], cmd);
    return;
  }
  await runAutonomic(rest, cmd);
}

/** `rax autonomic`: deprecated alias of `rax reflex`. The notice goes to stderr only. */
export async function runAutonomicAlias(args: string[], io: CortexOpsIo = {}): Promise<void> {
  console.error(
    "rax autonomic is deprecated: use 'rax reflex' for stimulus rules, or 'rax bot' / 'rax cortex autonomic' for persistent bots.",
  );
  await runReflex(args, io, "autonomic");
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
