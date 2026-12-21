/**
 * Bundled Cortex Desk skill packs (`cortex-runs`, `cortex-inbox`, `cortex-mcp`,
 * `cortex-settings`) and progressive-disclosure intent router.
 *
 * Mirrors `cortex-orchestration-skill.ts`:
 * - Layer 1 (catalog): compact `SKILL.md` frontmatter (~30–50 tokens).
 * - Layer 2 (body): concise playbook loaded on demand via pin or `activate-skill`.
 * - Layer 3 (tools): flat `Effect.Schema` tools attached only when matched, pinned,
 *   or rehydrated from persisted `cortex_chat_turns`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSKILLmd } from "@reactive-agents/reactive-intelligence";
import type { CortexSkillsConfig } from "./cortex-agent-config.js";
import { estimateTokens } from "./cortex-orchestration-skill.js";
import { getCortexAppRoot } from "./skill-directories.js";

/** Canonical names of the 5 progressive-disclosure Cortex Desk skill packs. */
export const DESK_SKILL_PACK_NAMES = [
  "cortex-runs",
  "cortex-inbox",
  "cortex-mcp",
  "cortex-settings",
  "cortex-lab",
] as const;

/** Union type of bundled Cortex Desk skill pack names. */
export type DeskSkillPackName = (typeof DESK_SKILL_PACK_NAMES)[number];

/** Backwards-compatible aliases for renamed desk skill packs in persisted turns/pins. */
export const DESK_SKILL_PACK_ALIASES: Readonly<Record<string, DeskSkillPackName>> = {
  "cortex-settings-readonly": "cortex-settings",
};

/** Hard token ceiling for each pack's catalog entry (`name` + `description`). */
export const DESK_SKILL_CATALOG_MAX_TOKENS = 120;

/** Safe desk tools permitted directly in `auto` mode. */
export const DESK_SAFE_TOOL_NAMES = [
  "list_runs",
  "get_run_summary",
  "list_inbox_items",
  "list_mcp_servers",
  "list_connector_presets",
  "get_cortex_settings_summary",
  "get_model_calibration",
  "update_cortex_preference",
  "list_lab_agents",
  "list_skills",
  "list_eval_cases",
  "eval_gate",
] as const;

/** Mutating or high-impact desk tools that are always approval-gated in `auto` mode. */
export const DESK_APPROVAL_GATED_TOOL_NAMES = [
  "cancel_run",
  "rerun_run",
  "delete_run",
  "resolve_decision_gate",
  "set_mcp_server_enabled",
  "test_mcp_server",
  "delete_mcp_server",
  "update_budget_limit",
  "save_lab_agent",
  "delete_lab_agent",
  "delete_skill",
  "set_agent_skill_mode",
  "run_eval_case",
] as const;

/** Flat tool names owned by each desk skill pack. */
export const DESK_SKILL_TOOL_NAMES: Readonly<Record<DeskSkillPackName, readonly string[]>> = {
  "cortex-runs": ["list_runs", "get_run_summary", "cancel_run", "rerun_run", "delete_run"],
  "cortex-inbox": ["list_inbox_items", "resolve_decision_gate"],
  "cortex-mcp": [
    "list_mcp_servers",
    "list_connector_presets",
    "set_mcp_server_enabled",
    "test_mcp_server",
    "delete_mcp_server",
  ],
  "cortex-settings": [
    "get_cortex_settings_summary",
    "get_model_calibration",
    "update_cortex_preference",
    "update_budget_limit",
  ],
  "cortex-lab": [
    "list_lab_agents",
    "save_lab_agent",
    "delete_lab_agent",
    "list_skills",
    "delete_skill",
    "set_agent_skill_mode",
    "list_eval_cases",
    "run_eval_case",
    "eval_gate",
  ],
};

/** Summary of a bundled desk skill catalog entry with deterministic token estimates. */
export interface DeskSkillCatalog {
  readonly name: DeskSkillPackName;
  readonly description: string;
  readonly filePath: string;
  readonly catalogTokens: number;
  readonly bodyTokens: number;
}

const PACK_SET: ReadonlySet<string> = new Set(DESK_SKILL_PACK_NAMES);

/** Directory containing Cortex's bundled `.agents/skills` packages. */
export function deskSkillDir(): string {
  return path.join(getCortexAppRoot(), ".agents", "skills");
}

/** Absolute path to a bundled desk pack's `SKILL.md`. */
export function deskSkillFile(name: DeskSkillPackName): string {
  return path.join(deskSkillDir(), name, "SKILL.md");
}

/** Load and parse a bundled desk skill catalog entry. */
export function loadDeskSkillCatalog(
  name: DeskSkillPackName,
  filePath: string = deskSkillFile(name),
): DeskSkillCatalog | null {
  const parsed = parseSKILLmd(filePath);
  if (!parsed) return null;
  const catalogLine = `${parsed.name}: ${parsed.description}`;
  return {
    name,
    description: parsed.description,
    filePath: parsed.filePath,
    catalogTokens: estimateTokens(catalogLine),
    bodyTokens: estimateTokens(parsed.instructions),
  };
}

/** Normalize a canonical pack name or legacy alias (e.g. `cortex-settings-readonly` → `cortex-settings`). */
export function normalizeDeskSkillPackName(name: string): DeskSkillPackName | undefined {
  const lower = name.toLowerCase();
  if (PACK_SET.has(lower)) return lower as DeskSkillPackName;
  return DESK_SKILL_PACK_ALIASES[lower];
}

/** Whether a skill name matches one of the 4 bundled desk packs (or a legacy alias). */
export function isDeskSkillPackName(name: string): name is DeskSkillPackName {
  return PACK_SET.has(name.toLowerCase());
}

const RUNS_DIRECT_RE =
  /\b(?:list_runs|get_run_summary|cancel_run|rerun_run|delete_run|cortex-runs)\b/i;
const RUNS_ACTION_RE =
  /\b(?:list|show|get|view|check|find|inspect|recent|last|failed|cancel|stop|abort|terminate|rerun|re-run|retry|delete|remove|why\s+did|diagnose|cause|lineage|summary|cost)\b/i;
const RUNS_NOUN_RE = /\bruns?\b/i;

const INBOX_DIRECT_RE = /\b(?:list_inbox_items|resolve_decision_gate|cortex-inbox)\b/i;
const INBOX_RE =
  /\b(?:bot\s+)?inbox\b|\bdecision[- ]?gates?\b|\bwork[- ]?items?\b|\b(?:approve|deny|resolve)\s+(?:the\s+|a\s+)?gate\b|\bactive\s+waits?\b|\bdurable\s+waits?\b|\bpending\s+(?:approvals?|gates?|items?)\b/i;

const MCP_DIRECT_RE =
  /\b(?:list_mcp_servers|list_connector_presets|set_mcp_server_enabled|test_mcp_server|delete_mcp_server|cortex-mcp)\b/i;
const MCP_RE = /\bmcp\s+servers?\b|\bconnector\s+(?:gallery|presets?|catalog)\b|\b(?:list|show|browse)\s+(?:available\s+|my\s+)?connectors?\b|\bmcp\b.{0,32}\b(?:list|show|enable|disable|toggle|test|probe|delete|remove|status|connected|tools?)\b|\b(?:list|show|enable|disable|toggle|test|probe|delete|remove)\b.{0,32}\bmcp\b/i;

const SETTINGS_DIRECT_RE =
  /\b(?:get_cortex_settings_summary|get_model_calibration|update_cortex_preference|update_budget_limit|cortex-settings|cortex-settings-readonly)\b/i;
const SETTINGS_RE =
  /\bcortex\s+settings\b|\bsettings\s+summary\b|\bpreferences?\b|\b(?:which|what|configured)\s+providers?\b|\bdefault\s+(?:provider|model)\b|\bollama\s+(?:models?|endpoint)\b|\bbudget\s+(?:spend|utilization|status|limit|cap)s?\b|\bspend\s+(?:limit|cap)s?\b|\bmodel\s+calibration\b|\bcalibration\s+(?:for|stats|summary)\b|\b(?:voice|web\s*search)\s+(?:enabled|status|settings|flags?|rate|speed|language|mic|auto[- ]?speak|barge[- ]?in)\b|\b(?:light|dark|system)\s+(?:mode|theme)\b|\bswitch\s+(?:to\s+)?(?:light|dark)\b|\breduce(?:d)?\s+motion\b|\bnotification(?:s|\s+level)?\b|\bdebug\s+mode\b|\bhover\s+tooltips?\b|\btooltips?\b|\brun\s+retention\b|\bretention\s+days\b/i;

const LAB_DIRECT_RE =
  /\b(?:list_lab_agents|save_lab_agent|delete_lab_agent|list_skills|delete_skill|set_agent_skill_mode|list_eval_cases|run_eval_case|cortex-lab)\b/i;
const LAB_RE =
  /\blab\s+agents?\b|\bsaved\s+agents?\b|\b(?:save|create|update|delete|remove|list|show)\s+(?:a\s+|new\s+|my\s+)?lab\s+agent\b|\b(?:list|show|delete|remove)\s+(?:my\s+|saved\s+|library\s+)?skills?\b|\b(?:agent|living)\s+skill\s+mode\b|\beval\s+(?:cases?|sets?|suite)\b|\b(?:list|show|run)\s+(?:an?\s+|my\s+)?eval\s+(?:case|set)\b/i;

/**
 * Deterministic, zero-LLM intent matcher for the 5 Cortex Desk skill packs.
 * Casual chat turns return `[]` so they never incur extra tool schemas.
 */
export function matchDeskSkillPacks(message: string): readonly DeskSkillPackName[] {
  const text = message.trim();
  if (text.length === 0) return [];
  const matched: DeskSkillPackName[] = [];
  if (RUNS_DIRECT_RE.test(text) || (RUNS_NOUN_RE.test(text) && RUNS_ACTION_RE.test(text))) {
    matched.push("cortex-runs");
  }
  if (INBOX_DIRECT_RE.test(text) || INBOX_RE.test(text)) {
    matched.push("cortex-inbox");
  }
  if (MCP_DIRECT_RE.test(text) || MCP_RE.test(text)) {
    matched.push("cortex-mcp");
  }
  if (SETTINGS_DIRECT_RE.test(text) || SETTINGS_RE.test(text)) {
    matched.push("cortex-settings");
  }
  if (LAB_DIRECT_RE.test(text) || LAB_RE.test(text)) {
    matched.push("cortex-lab");
  }
  return matched;
}

/** Merge sticky active packs, explicit skill pins, and current-turn intent matches. */
export function resolveDeskPacksForTurn(opts: {
  readonly message: string;
  readonly activePacks?: readonly DeskSkillPackName[] | undefined;
  readonly pinnedSkills?: readonly string[] | undefined;
}): readonly DeskSkillPackName[] {
  const out = new Set<DeskSkillPackName>(opts.activePacks ?? []);
  for (const pin of opts.pinnedSkills ?? []) {
    const normalized = normalizeDeskSkillPackName(pin);
    if (normalized) out.add(normalized);
  }
  for (const m of matchDeskSkillPacks(opts.message)) out.add(m);
  return DESK_SKILL_PACK_NAMES.filter((name) => out.has(name));
}

/** Add the bundled skills directory and optional pack pins when any desk pack is active. */
export function withDeskSkills(
  skills: CortexSkillsConfig,
  activePacks: readonly DeskSkillPackName[],
  opts: { readonly pin?: boolean } = {},
): CortexSkillsConfig {
  if (activePacks.length === 0) return skills;
  const existing = activePacks.filter((name) => fs.existsSync(deskSkillFile(name)));
  if (existing.length === 0) return skills;
  const dir = deskSkillDir();
  const paths = skills.paths.includes(dir) ? skills.paths : [...skills.paths, dir];
  const prevActivate = skills.activate ?? [];
  const lowerSet = new Set(prevActivate.map((s) => s.toLowerCase()));
  const activate = [...prevActivate];
  if (opts.pin) {
    for (const name of existing) {
      if (!lowerSet.has(name)) {
        lowerSet.add(name);
        activate.push(name);
      }
    }
  }
  return {
    ...skills,
    paths,
    ...(activate.length > 0 ? { activate } : {}),
  };
}

/** Append active desk pack names to per-turn skill pins without duplicates. */
export function composeDeskTurnSkills(
  turnPins: readonly string[],
  activePacks: readonly DeskSkillPackName[],
): string[] {
  if (activePacks.length === 0) return [...turnPins];
  const lowerSet = new Set(turnPins.map((s) => s.toLowerCase()));
  const out = [...turnPins];
  for (const name of activePacks) {
    if (!lowerSet.has(name)) {
      lowerSet.add(name);
      out.push(name);
    }
  }
  return out;
}
