import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  BOT_BLUEPRINT_IDS,
  buildBotScaffold,
  validateBotScaffoldReadiness,
  type BotBlueprintId,
  type BuildBotScaffoldOverrides,
  type ScaffoldCatchUpMode,
  type ScaffoldDeliveryTarget,
  type ScaffoldEffort,
  type ScaffoldRunContext,
} from "@reactive-agents/runtime";
import { fail, kv, muted, section, success } from "../ui.js";

function readFlag(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === flag && i + 1 < args.length) return args[i + 1];
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
  }
  return undefined;
}

/** `rax autonomic scaffold <blueprint> [--id ...] [--out ...] [--json]` */
export async function runAutonomicScaffold(args: readonly string[]): Promise<void> {
  const jsonMode = args.includes("--json");
  const positional = args.filter((a) => !a.startsWith("-"));
  const blueprintRaw = positional[0];
  if (!blueprintRaw || !BOT_BLUEPRINT_IDS.includes(blueprintRaw as BotBlueprintId)) {
    const msg = `Invalid or missing blueprint. Expected one of: ${BOT_BLUEPRINT_IDS.join(", ")}`;
    if (jsonMode) {
      console.log(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(fail(msg));
    }
    process.exitCode = 1;
    return;
  }

  const graceHoursRaw = readFlag(args, "--grace-hours");
  const precheckTimeoutRaw = readFlag(args, "--precheck-timeout");
  const overrides: BuildBotScaffoldOverrides = {
    ...(readFlag(args, "--id") ? { id: readFlag(args, "--id") } : {}),
    ...(readFlag(args, "--name") ? { name: readFlag(args, "--name") } : {}),
    ...(readFlag(args, "--event") ? { eventName: readFlag(args, "--event") } : {}),
    ...(readFlag(args, "--cron") ? { cron: readFlag(args, "--cron") } : {}),
    ...(readFlag(args, "--precheck") ? { precheckCommand: readFlag(args, "--precheck") } : {}),
    ...(precheckTimeoutRaw && Number.isFinite(Number(precheckTimeoutRaw))
      ? { precheckTimeoutMs: Number(precheckTimeoutRaw) }
      : {}),
    ...(graceHoursRaw && Number.isFinite(Number(graceHoursRaw))
      ? { graceMs: Number(graceHoursRaw) * 3_600_000 }
      : {}),
    ...(readFlag(args, "--catch-up") ? { catchUpMode: readFlag(args, "--catch-up") as ScaffoldCatchUpMode } : {}),
    ...(readFlag(args, "--session-mode") ? { runContext: readFlag(args, "--session-mode") as ScaffoldRunContext } : {}),
    ...(readFlag(args, "--effort") ? { effortOverride: readFlag(args, "--effort") as ScaffoldEffort } : {}),
    ...(readFlag(args, "--workspace") ? { workspaceOverride: readFlag(args, "--workspace") } : {}),
    ...(readFlag(args, "--delivery") ? { deliveryTarget: readFlag(args, "--delivery") as ScaffoldDeliveryTarget } : {}),
    ...(args.includes("--react") ? { letAutonomicReact: true } : {}),
  };

  const manifest = buildBotScaffold(blueprintRaw as BotBlueprintId, overrides);
  const readiness = validateBotScaffoldReadiness({
    botId: manifest.bot.id,
    triggers: manifest.triggers,
  });

  const outPath = readFlag(args, "--out");
  if (outPath) {
    const abs = resolve(outPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  if (jsonMode) {
    console.log(JSON.stringify({ ok: true, manifest, readiness, ...(outPath ? { outPath } : {}) }, null, 2));
    return;
  }

  console.log(section("Scaffolded Automation Bot"));
  console.log(kv("blueprint", manifest.blueprintId));
  console.log(kv("botId", manifest.bot.id));
  console.log(kv("trigger", `${manifest.triggers[0]!.name} (${manifest.triggers[0]!.kind})`));
  console.log(kv("readiness", readiness.ready ? "ready" : "not ready"));
  if (outPath) console.log(success(`Wrote manifest to ${outPath}`));
}

/** `rax autonomic validate <manifest-path> [--json]` */
export async function runAutonomicValidate(args: readonly string[]): Promise<void> {
  const jsonMode = args.includes("--json");
  const target = args.find((a) => !a.startsWith("-"));
  if (!target || !existsSync(resolve(target))) {
    const msg = target ? `Manifest file not found: ${target}` : "Provide a manifest JSON file path to validate.";
    if (jsonMode) {
      console.log(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(fail(msg));
    }
    process.exitCode = 1;
    return;
  }

  const parsed = JSON.parse(readFileSync(resolve(target), "utf8")) as {
    readonly bot?: { readonly id?: string };
    readonly triggers?: readonly Record<string, unknown>[];
  };
  const botId = parsed.bot?.id ?? "";
  const triggers = Array.isArray(parsed.triggers) ? parsed.triggers : [];
  const report = validateBotScaffoldReadiness({
    botId,
    triggers: triggers as Parameters<typeof validateBotScaffoldReadiness>[0]["triggers"],
  });

  if (jsonMode) {
    console.log(JSON.stringify({ ok: report.ready, botId, ...report }, null, 2));
  } else {
    console.log(section("Automation Readiness"));
    console.log(kv("botId", botId || "(missing)"));
    console.log(kv("ready", String(report.ready)));
    for (const e of report.errors) console.error(fail(`[${e.code}] ${e.message}`));
    for (const w of report.warnings) console.log(muted(`[warn:${w.code}] ${w.message}`));
  }

  if (!report.ready) process.exitCode = 1;
}
