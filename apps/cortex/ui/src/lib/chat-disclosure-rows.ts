/**
 * `/tools` picker rows for tool disclosure and the schema budget. Kept out of
 * `chat-menu-items.ts` (a giant) so the Builder field and this picker both lean on
 * `tool-disclosure.ts` and nothing here duplicates a list. Pure: the patch goes out
 * through `ctx.apply`.
 */
import type { MenuItem } from "./chat-menu.js";
import { disclosureChoice, disclosurePatch } from "./chat-quickbar.js";
import { DISCLOSURE_CHOICES, type DisclosureChoice, FRAMEWORK_DEFAULT_SCHEMA_BUDGET, disclosureLabel, parseSchemaBudget, schemaBudgetOf, schemaBudgetPatch } from "./tool-disclosure.js";

type Patch = Record<string, unknown>;

/** Quick budget choices (tokens per call). The typed value covers anything else. */
export const SCHEMA_BUDGET_PRESETS: readonly number[] = [2000, 4000, 8000];

/** What the rows read and run: the session config (read again when a row runs) and the single-choice apply. */
export interface DisclosureRowContext {
  readonly cfg: Patch;
  /** The selected model's tier default (`disclosureDefault` from the server); undefined = no model chosen. */
  readonly defaultMode?: DisclosureChoice;
  readonly apply: (what: string, patch: Patch) => void | Promise<void>;
}

/** `/tools [disclosure|budget] [n]` rows: the three disclosure modes, then the schema budget choices. */
export function disclosureRows(ctx: DisclosureRowContext, arg: string): MenuItem[] {
  const q = arg.trim().toLowerCase();
  const has = (...parts: string[]) => q === "" || parts.some((p) => p.toLowerCase().includes(q));
  const rows: MenuItem[] = [];

  const shown = disclosureChoice(ctx.cfg, ctx.defaultMode);
  for (const c of DISCLOSURE_CHOICES) {
    if (!has("disclosure", "show", c)) continue;
    const mark = c === ctx.defaultMode ? " (default)" : "";
    rows.push({ key: `disclosure:${c}`, icon: "eye", label: `Show tools: ${c}${mark}`, run: () => ctx.apply(`Tool disclosure: ${c}`, disclosurePatch(ctx.cfg, c, ctx.defaultMode)), active: shown === c, hint: "disclosure", detail: `${disclosureLabel[c]}${ctx.defaultMode === undefined && c === "auto" ? " · default depends on model size" : ""}` });
  }

  const budget = schemaBudgetOf(ctx.cfg.rawConfig);
  const setBudget = (value: number | undefined) => ctx.apply(value === undefined ? "Schema budget: default" : `Schema budget: ${value} tokens`, { rawConfig: schemaBudgetPatch(ctx.cfg.rawConfig, value) });
  if (has("budget", "schema", "tokens", "disclosure")) {
    rows.push({ key: "budget:default", icon: "steps", label: `Schema budget: default (${FRAMEWORK_DEFAULT_SCHEMA_BUDGET})`, run: () => setBudget(undefined), active: budget === undefined, hint: "budget", detail: "tokens the tools array may use per call; the framework picks" });
    for (const n of SCHEMA_BUDGET_PRESETS) {
      rows.push({ key: `budget:${n}`, icon: "steps", label: `Schema budget: ${n} tokens`, run: () => setBudget(n), active: budget === n, hint: "budget" });
    }
  }

  // `/tools budget 3000` or `/tools 3000`: a typed number becomes a row, or says why it cannot be one.
  const typed = /^(?:(?:budget|schema)\s+)?(\d[\d.]*|-\d+)$/.exec(q)?.[1];
  if (typed !== undefined) {
    const parsed = parseSchemaBudget(typed);
    if (parsed.value !== undefined) {
      const n = parsed.value;
      rows.push({ key: `budget:n:${n}`, icon: "edit", label: `Schema budget: ${n} tokens`, run: () => setBudget(n), active: budget === n, hint: "budget" });
    } else if (parsed.error !== undefined) {
      rows.push({ key: "budget:n:invalid", icon: "edit", label: `Schema budget: ${typed}`, run: () => {}, disabled: parsed.error, hint: "budget" });
    }
  }
  return rows;
}
