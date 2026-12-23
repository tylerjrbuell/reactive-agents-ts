/**
 * The verify command Settings holds (`verifyCommand` preference, for example `bun test` or
 * `tsc --noEmit`): the harness runs it at the exit gate after a run made workspace edits, and a
 * non-zero exit keeps the run from reporting success (`HarnessConfig.verifyCommand`).
 *
 * A per-agent `harness.verifyCommand` wins over the Settings value. Only the desk user sets this
 * preference (`settings-ops.ts` refuses it for ops callers, a run token included): the command
 * runs as a trusted shell command at the exit gate (`cortex-shell-overlay.ts`), so an agent must
 * not be able to choose it.
 */
import { Effect } from "effect";
import type { CortexDb } from "../db/toolset-queries.js";
import { getPreferences } from "./preferences.js";

/** The Settings verify command, trimmed, or `undefined` when none is set. */
export function settingsVerifyCommand(db: CortexDb): string | undefined {
  const raw = Effect.runSync(getPreferences(db)).verifyCommand.trim();
  return raw === "" ? undefined : raw;
}

/**
 * `harness` with the Settings verify command filled in when the agent's own harness sets none.
 * Returns `harness` unchanged (same object, possibly `undefined`) when there is nothing to add.
 */
export function withSettingsVerifyCommand(
  db: CortexDb,
  harness: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const own = harness?.verifyCommand;
  if (typeof own === "string" && own.trim() !== "") return harness;
  const fromSettings = settingsVerifyCommand(db);
  return fromSettings === undefined ? harness : { ...harness, verifyCommand: fromSettings };
}
