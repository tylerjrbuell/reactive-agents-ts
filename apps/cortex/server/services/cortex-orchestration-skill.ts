/**
 * Bundled `cortex-orchestration` skill metadata and progressive-disclosure intent router.
 *
 * Layer 1 (catalog): compact `SKILL.md` frontmatter (<250 tokens), discovered via
 * `apps/cortex/.agents/skills` without bloating casual chat turns.
 * Layer 2 (body): compact playbook loaded on demand via `activate-skill` or per-turn pin.
 * Layer 3 (tools): the 6 flat `Effect.Schema` autonomics tools attached only when the
 * user naturally asks to orchestrate autonomics, pins `cortex-orchestration`, or uses `/agent`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSKILLmd } from "@reactive-agents/reactive-intelligence";
import type { CortexSkillsConfig } from "./cortex-agent-config.js";
import { composeDeskTurnSkills, type DeskSkillPackName } from "./cortex-desk-skills.js";
import { cortexBuiltinSkillsDir } from "./skill-directories.js";

/** Canonical name of the bundled Cortex orchestration skill. */
export const CORTEX_ORCHESTRATION_SKILL_NAME = "cortex-orchestration";

/** Hard token ceiling for the skill's catalog entry (`name` + `description`). */
export const CORTEX_ORCHESTRATION_CATALOG_MAX_TOKENS = 250;

/** Summary of the bundled `cortex-orchestration` skill with deterministic token estimates. */
export interface CortexOrchestrationSkillCatalog {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly catalogTokens: number;
  readonly bodyTokens: number;
}

/** Directory containing Cortex's bundled `.agents/skills` packages. */
export function cortexOrchestrationSkillDir(): string {
  return cortexBuiltinSkillsDir();
}

/** Absolute path to the bundled `cortex-orchestration/SKILL.md` file. */
export function cortexOrchestrationSkillFile(): string {
  return path.join(cortexOrchestrationSkillDir(), CORTEX_ORCHESTRATION_SKILL_NAME, "SKILL.md");
}

/** Deterministic token estimate (chars / 4 rounded up) for budget guards and tests. */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : Math.ceil(trimmed.length / 4);
}

/** Load and parse the bundled `cortex-orchestration` skill catalog entry. */
export function loadCortexOrchestrationSkillCatalog(
  filePath: string = cortexOrchestrationSkillFile(),
): CortexOrchestrationSkillCatalog | null {
  const parsed = parseSKILLmd(filePath);
  if (!parsed) return null;
  const catalogLine = `${parsed.name}: ${parsed.description}`;
  return {
    name: parsed.name,
    description: parsed.description,
    filePath: parsed.filePath,
    catalogTokens: estimateTokens(catalogLine),
    bodyTokens: estimateTokens(parsed.instructions),
  };
}

const DIRECT_TOOL_RE =
  /\b(?:list_autonomics|create_autonomic|update_autonomic|simulate_autonomic_trigger|run_autonomic_now|delete_autonomic|list_triggers|upsert_trigger|toggle_trigger|simulate_trigger|delete_trigger|list_connector_resources|create_connector_trigger|list_fleet_bots|get_bot_team|update_bot_team|delegate_plan|spawn_worker|list_workers|message_worker|stop_worker|clear_completed_workers|pin_memory|tidy_memory|memory_graph|cortex-orchestration)\b/i;

const AUTONOMIC_ACTION_RE =
  /\b(?:list|show|get|view|check|find|inspect|create|make|add|new|build|set\s*up|configure|update|edit|modify|change|pause|stop|disable|enable|resume|start|simulate|dry[- ]?run|test|run|trigger|fire|execute|delete|remove|drop|schedule|manage|orchestrate)\b/i;

const AUTONOMIC_NOUN_RE = /\bautonomics?\b/i;
const AUTONOMIC_QUERY_RE = /\b(?:my|all|active|paused|configured|existing|which)\s+autonomics?\b/i;
const BOT_SCHEDULE_RE =
  /\b(?:create|make|set\s*up|configure|update|pause|resume|simulate|trigger|delete|list|show|run)\b.{0,48}\b(?:cron\s+(?:job|schedule|agent|bot)|scheduled?\s+(?:agent|bot|job)|bot\s*home|trigger\s+rule)\b/i;

/**
 * Deterministic, zero-LLM intent check for natural-language Autonomics orchestration requests.
 * Casual chat turns return `false` so they never incur the 6 tool schemas or skill body.
 */
export function isAutonomicsOrchestrationIntent(message: string): boolean {
  const text = message.trim();
  if (text.length === 0) return false;
  if (DIRECT_TOOL_RE.test(text)) return true;
  if (AUTONOMIC_QUERY_RE.test(text)) return true;
  if (AUTONOMIC_NOUN_RE.test(text) && AUTONOMIC_ACTION_RE.test(text)) return true;
  return BOT_SCHEDULE_RE.test(text);
}

/** Decide whether the 6 flat autonomics tools should attach for a given chat turn. */
export function shouldAttachAutonomicsForTurn(opts: {
  readonly message: string;
  readonly agentControl: boolean;
  readonly pinnedSkills?: readonly string[] | undefined;
  readonly attached: boolean;
  readonly alreadyActive?: boolean | undefined;
}): boolean {
  if (!opts.attached) return false;
  if (opts.agentControl) return true;
  if (opts.alreadyActive) return true;
  if (opts.pinnedSkills?.some((s) => s.toLowerCase() === CORTEX_ORCHESTRATION_SKILL_NAME)) return true;
  return isAutonomicsOrchestrationIntent(opts.message);
}

/**
 * Add the bundled `apps/cortex/.agents/skills` root (and optionally pin
 * `cortex-orchestration`) only when orchestration is active for the turn/session.
 */
export function withCortexOrchestrationSkill(
  skills: CortexSkillsConfig,
  opts: { readonly pin?: boolean } = {},
): CortexSkillsConfig {
  const dir = cortexOrchestrationSkillDir();
  if (!fs.existsSync(cortexOrchestrationSkillFile())) return skills;
  const paths = skills.paths.includes(dir) ? skills.paths : [...skills.paths, dir];
  const prevActivate = skills.activate ?? [];
  const hasPin = prevActivate.some((s) => s.toLowerCase() === CORTEX_ORCHESTRATION_SKILL_NAME);
  const activate = opts.pin && !hasPin ? [...prevActivate, CORTEX_ORCHESTRATION_SKILL_NAME] : prevActivate;
  return {
    ...skills,
    paths,
    ...(activate.length > 0 ? { activate } : {}),
  };
}

/**
 * Strip any pre-existing `cortex-orchestration` pin from `skills.activate` so
 * `run-started.config.skills.pinned` stays truthful under Read-only posture.
 */
export function withoutCortexOrchestrationSkillPin(skills: CortexSkillsConfig): CortexSkillsConfig {
  if (!skills.activate?.length) return skills;
  const filtered = skills.activate.filter((s) => s.toLowerCase() !== CORTEX_ORCHESTRATION_SKILL_NAME);
  if (filtered.length === skills.activate.length) return skills;
  const { activate: _dropped, ...rest } = skills;
  return filtered.length > 0 ? { ...rest, activate: filtered } : rest;
}

/** Append `cortex-orchestration` (and any active desk skill packs) to per-turn skill pins. */
export function composeAutonomicsTurnSkills(
  turnPins: readonly string[],
  shouldPin: boolean,
  deskPacks?: readonly DeskSkillPackName[],
): string[] {
  const withAutonomics =
    !shouldPin || turnPins.some((s) => s.toLowerCase() === CORTEX_ORCHESTRATION_SKILL_NAME)
      ? [...turnPins]
      : [...turnPins, CORTEX_ORCHESTRATION_SKILL_NAME];
  return deskPacks && deskPacks.length > 0 ? composeDeskTurnSkills(withAutonomics, deskPacks) : withAutonomics;
}
