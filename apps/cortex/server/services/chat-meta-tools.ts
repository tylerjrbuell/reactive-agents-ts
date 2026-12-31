import type { CortexMetaToolsConfig } from "./cortex-agent-config.js";

/**
 * The meta-tools a chat session builds with. Default short-horizon Execute chats keep only
 * `recall` on (matching `chatDefaultConfig()`: `brief`, `find`, `pulse`, `harnessSkill`, and
 * `todo` stay off so Turn 0 stays <= 11 tools). Plan mode and `longHorizon` switch `todo` on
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
      recall: true,
      harnessSkill: false,
      todo: wantTodo,
    };
  }
  if (!wantTodo || base.todo === true) return base;
  return { ...base, enabled: base.enabled ?? true, todo: true };
}

/**
 * True when switching a session to Plan mode needs a rebuilt agent: its `todo` meta-tool is added
 * by Plan mode ({@link chatMetaTools}) and an agent built in Execute mode has none.
 */
export const planModeAddsTodo = (raw: unknown, enableTools: boolean): boolean =>
  chatMetaTools(raw, "plan", enableTools)?.todo === true && chatMetaTools(raw, "execute", enableTools)?.todo !== true;
