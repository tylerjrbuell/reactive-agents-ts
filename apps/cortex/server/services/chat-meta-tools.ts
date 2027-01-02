import type { CortexMetaToolsConfig } from "./cortex-agent-config.js";
import { pickedOptInTools, usesLeanCore } from "./posture-tool-surface.js";
import { resolveToolPosture } from "./tool-posture.js";

/**
 * Whether the agent of a chat may ask its user a question mid-turn (`request_user_input`). An
 * explicit `rawConfig.userInteraction` wins. Otherwise a lean-core chat asks only in Plan mode or
 * when it picked the tool, and every other posture asks.
 */
export function chatAsksQuestions(cfg: Readonly<Record<string, unknown>>, mode: "plan" | "execute"): boolean {
  const explicit = (cfg.rawConfig as { userInteraction?: unknown } | undefined)?.userInteraction;
  if (explicit !== undefined) return explicit !== false;
  return mode === "plan" || !usesLeanCore(resolveToolPosture(cfg)) || pickedOptInTools(cfg).includes("request_user_input");
}

/**
 * The meta-tools a chat session builds with. A default Execute chat has none (matching
 * `chatDefaultConfig()`). Plan mode and `longHorizon` switch `todo` on
 * unless the user decided otherwise (`metaTools.enabled: false` or an explicit `todo: false`
 * in non-Plan mode both stand). Tools-off chats have no tool loop, so they are untouched.
 */
export function chatMetaTools(
  raw: unknown,
  mode: "plan" | "execute",
  enableTools: boolean,
  longHorizon = false,
): CortexMetaToolsConfig | undefined {
  const base = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as CortexMetaToolsConfig) : undefined;
  if (!enableTools) return base;
  if (base?.enabled === false) return base;
  const wantTodo =
    base?.todo === true ||
    mode === "plan" ||
    (longHorizon && base?.todo !== false);
  if (base === undefined) {
    return {
      enabled: true,
      brief: false,
      find: false,
      pulse: false,
      recall: false,
      harnessSkill: false,
      todo: wantTodo,
    };
  }
  if (!wantTodo || base.todo === true) return base;
  return { ...base, enabled: base.enabled ?? true, todo: true };
}

/**
 * True when Plan mode adds a tool the session's Execute-mode agent lacks: the `todo` meta-tool
 * ({@link chatMetaTools}) or `request_user_input` ({@link chatAsksQuestions}).
 */
export function planModeAddsTools(cfg: Readonly<Record<string, unknown>>, enableTools: boolean): boolean {
  const adds = (has: (mode: "plan" | "execute") => boolean): boolean => has("plan") && !has("execute");
  return (
    adds((mode) => chatMetaTools(cfg.metaTools, mode, enableTools)?.todo === true) ||
    (enableTools && adds((mode) => chatAsksQuestions(cfg, mode)))
  );
}
