/**
 * automation-scaffold.ts — Cortex orchestration & scaffolding service over
 * `@reactive-agents/runtime`'s 7-capability `buildBotScaffold` and
 * `validateBotScaffoldReadiness`.
 */
import { Effect } from "effect";
import {
  buildBotScaffold,
  validateBotScaffoldReadiness,
  type AutomationReadinessReport,
  type BotBlueprintId,
  type BuildBotScaffoldOverrides,
} from "@reactive-agents/runtime";
import {
  createAutonomic,
  listAutonomics,
  type AutonomicsDb,
  type AutonomicsGateway,
} from "./autonomics.js";
import type { BotInboxOptions } from "./bot-inbox.js";
import { emitResourceChanged } from "./resource-events.js";
import {
  createTrigger,
  listTriggers,
  simulateTrigger,
  type SimulateTriggerResult,
  type TriggerRecord,
} from "./triggers.js";

export interface ScaffoldAutomationBotInput {
  readonly blueprintId: BotBlueprintId;
  readonly overrides?: BuildBotScaffoldOverrides;
  readonly reuseExistingBot?: boolean;
  readonly dryRun?: boolean;
}

export type ScaffoldAutomationBotResult =
  | {
      readonly ok: true;
      readonly blueprintId: BotBlueprintId;
      readonly botId: string;
      readonly triggers: readonly TriggerRecord[];
      readonly readiness: AutomationReadinessReport;
      readonly dryRun?: SimulateTriggerResult;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly error: string;
    };

/**
 * Atomically scaffold a 7-capability Autonomic bot + Reflex trigger(s),
 * validate readiness, and optionally run a 0-token `simulateTrigger` dry-run.
 */
export async function scaffoldAutomationBot(
  db: AutonomicsDb,
  gateway: AutonomicsGateway,
  input: ScaffoldAutomationBotInput,
  inboxOpts: BotInboxOptions = {},
): Promise<ScaffoldAutomationBotResult> {
  const manifest = buildBotScaffold(input.blueprintId, input.overrides);
  const existing = await listAutonomics(db, gateway, inboxOpts);
  const botExists = existing.autonomics.some((b) => b.id === manifest.bot.id);

  if (!botExists) {
    const createdBot = await createAutonomic(db, gateway, {
      id: manifest.bot.id,
      name: manifest.bot.name,
      description: manifest.bot.description,
      soul: manifest.bot.soul,
      toolPosture: manifest.bot.toolPosture,
      ...(manifest.bot.provider ? { provider: manifest.bot.provider } : {}),
      ...(manifest.bot.model ? { model: manifest.bot.model } : {}),
    });
    if (!createdBot.ok) {
      return {
        ok: false,
        status: createdBot.status,
        code: createdBot.code,
        error: createdBot.error,
      };
    }
  } else if (!input.reuseExistingBot) {
    return {
      ok: false,
      status: 409,
      code: "already-exists",
      error: `Autonomic "${manifest.bot.id}" already exists (pass reuseExistingBot: true to attach triggers).`,
    };
  }

  const createdTriggers: TriggerRecord[] = [];
  for (const t of manifest.triggers) {
    const res = await Effect.runPromise(
      createTrigger(db, {
        autonomicId: manifest.bot.id,
        name: t.name,
        kind: t.kind,
        enabled: t.enabled,
        config: t.config,
        flowControl: t.flowControl,
        promptTemplate: t.promptTemplate,
      }),
    );
    if (!res.ok) {
      return { ok: false, status: res.status, code: res.code, error: res.error };
    }
    createdTriggers.push(res.trigger);
  }

  const readiness = validateBotScaffoldReadiness({
    botId: manifest.bot.id,
    triggers: createdTriggers,
  });

  let dryRun: SimulateTriggerResult | undefined;
  if (input.dryRun !== false && createdTriggers.length > 0) {
    const sim = await Effect.runPromise(
      simulateTrigger(db, { triggerId: createdTriggers[0]!.id }, inboxOpts),
    );
    if (sim.ok) dryRun = sim.result;
  }

  emitResourceChanged("autonomics", "scaffold", manifest.bot.id);
  return {
    ok: true,
    blueprintId: input.blueprintId,
    botId: manifest.bot.id,
    triggers: createdTriggers,
    readiness,
    ...(dryRun ? { dryRun } : {}),
  };
}

/** Validate an existing Autonomic bot and its saved Reflexes against the 7 standards. */
export async function validateAutomationReadiness(
  db: AutonomicsDb,
  gateway: AutonomicsGateway,
  autonomicId: string,
  inboxOpts: BotInboxOptions = {},
): Promise<
  | ({ readonly ok: true; readonly botId: string; readonly triggerCount: number } & AutomationReadinessReport)
  | { readonly ok: false; readonly status: number; readonly code: string; readonly error: string }
> {
  const listed = await listAutonomics(db, gateway, inboxOpts);
  const bot = listed.autonomics.find((b) => b.id === autonomicId);
  if (!bot) {
    return { ok: false, status: 404, code: "not-found", error: `Autonomic "${autonomicId}" not found.` };
  }
  const triggers = await Effect.runPromise(listTriggers(db, { autonomicId }));
  const report = validateBotScaffoldReadiness({ botId: autonomicId, triggers });
  return {
    ok: true,
    botId: autonomicId,
    triggerCount: triggers.length,
    ...report,
  };
}
