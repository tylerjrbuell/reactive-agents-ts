/**
 * ScheduleRegistry synchronization helper for `ReflexRuntimeSupervisor`.
 * Keeps cron schedules in sync with `cortex_triggers`.
 */
import { Effect } from "effect";
import type { ScheduleRegistryService } from "@reactive-agents/gateway";
import type { TriggerRecord } from "../triggers-eval.js";

/** Sync enabled cron `schedule` triggers into the persistent `ScheduleRegistry`. */
export async function syncScheduleRegistry(
  registry: ScheduleRegistryService,
  triggers: readonly TriggerRecord[],
  defaultGraceMs: number,
): Promise<void> {
  const existingSchedules = await Effect.runPromise(registry.list());
  const existingMap = new Map(existingSchedules.map((s) => [s.id, s]));

  for (const s of existingSchedules) {
    const t = triggers.find((tr) => tr.id === s.id);
    if (!t || !t.enabled || t.kind !== "schedule" || !t.config.cron) {
      await Effect.runPromise(registry.remove(s.id).pipe(Effect.ignore));
    }
  }

  for (const t of triggers) {
    if (!t.enabled || t.kind !== "schedule" || !t.config.cron) continue;
    const catchUp = {
      mode: t.config.catchUp?.mode ?? ("fire-once" as const),
      ...(t.config.catchUp?.maxFires !== undefined ? { maxFires: t.config.catchUp.maxFires } : {}),
    };
    const graceMs = t.config.catchUp?.graceMs ?? defaultGraceMs;
    const cur = existingMap.get(t.id);
    if (!cur) {
      await Effect.runPromise(
        registry
          .create({
            id: t.id,
            name: t.name,
            cron: t.config.cron,
            ...(t.config.timezone ? { timezone: t.config.timezone } : {}),
            instruction: t.promptTemplate || t.name,
            agentId: t.autonomicId,
            catchUp,
            graceMs,
            source: "api",
          })
          .pipe(Effect.ignore),
      );
    } else if (
      cur.cron !== t.config.cron ||
      cur.timezone !== t.config.timezone ||
      cur.graceMs !== graceMs ||
      JSON.stringify(cur.catchUp) !== JSON.stringify(catchUp)
    ) {
      await Effect.runPromise(
        registry
          .update(t.id, {
            cron: t.config.cron,
            ...(t.config.timezone ? { timezone: t.config.timezone } : {}),
            catchUp,
            graceMs,
          })
          .pipe(Effect.ignore),
      );
    }
  }
}
