/**
 * activated-skills-carry.ts — skills activated via `activate-skill`, carried across chat turns.
 *
 * Each chat turn is a new root run, so a skill activated mid-turn via `activate-skill`
 * would otherwise disappear on the next turn and force redundant `activate-skill` calls.
 * Mirrors `discovered-tools-carry.ts`:
 *  - {@link ACTIVATED_SKILLS_CARRY_LIMIT} — LRU count cap (5) so long sessions don't bloat.
 *  - {@link MAX_ACTIVATED_SKILLS_BODY_CHARS} — total rendered skill-body char cap (~6k tokens).
 *  - {@link ActivatedSkillsCarry} — per-session LRU carried skill names.
 *  - {@link InitialActivatedSkillsOption} — names restored into a rebuilt session.
 *  - {@link mergeTurnSkills} — merges carried skills with per-turn `{ skills: { activate } }`.
 *  - {@link activatedSkillNamesOfResult} — extracts `skill-activated` ledger entries from a buffered result.
 */

/** Most activated skill names a session carries across turns (LRU, newest kept). */
export const ACTIVATED_SKILLS_CARRY_LIMIT = 5;

/** Maximum combined character budget for rendered `<skill_content>` bodies at bootstrap (~6k tokens). */
export const MAX_ACTIVATED_SKILLS_BODY_CHARS = 24_000;

/** Session option: skill names a host restores into a rebuilt chat session. */
export interface InitialActivatedSkillsOption {
  /**
   * Skill names activated in earlier turns of this conversation, read back from
   * `session.activatedSkills()` before the session was dropped. Seeded into each
   * subsequent turn's run pins (newest {@link ACTIVATED_SKILLS_CARRY_LIMIT} kept).
   */
  readonly initialActivatedSkills?: readonly string[];
}

/** Keep the newest {@link ACTIVATED_SKILLS_CARRY_LIMIT} distinct non-empty names (case-insensitive dedupe, newest wins). */
const capNewestSkills = (names: readonly unknown[]): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = names.length - 1; i >= 0; i--) {
    const raw = names[i];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= ACTIVATED_SKILLS_CARRY_LIMIT) break;
  }
  return out.reverse();
};

/**
 * The session's held activated skill names (LRU, capped at {@link ACTIVATED_SKILLS_CARRY_LIMIT}).
 */
export class ActivatedSkillsCarry {
  #names: readonly string[];

  constructor(initial?: readonly string[]) {
    this.#names = capNewestSkills(initial ?? []);
  }

  /** Held skill names, oldest first. */
  get names(): readonly string[] {
    return this.#names;
  }

  /** Record one newly activated (or re-referenced) skill, bumping it to most-recent. */
  add(name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    this.#names = capNewestSkills([...this.#names, trimmed]);
  }

  /** Replace or merge a batch of activated skill names (oldest first). */
  update(names: readonly string[]): void {
    this.#names = capNewestSkills(names);
  }

  /** Clear all carried skills (e.g. on session reset). */
  clear(): void {
    this.#names = [];
  }
}

/**
 * Merge session-carried activated skills with a turn's explicit `{ skills: { activate } }`.
 * Returns `{}` when both are empty so runs without skills remain byte-identical.
 */
export const mergeTurnSkills = (
  carried: readonly string[],
  turnSkills?: { readonly activate?: readonly string[] },
): { readonly skills: { readonly activate: readonly string[] } } | Record<string, never> => {
  const merged = capNewestSkills([...carried, ...(turnSkills?.activate ?? [])]);
  return merged.length > 0 ? { skills: { activate: merged } } : {};
};

/**
 * Extract bootstrap auto-activated and `skill-activated` ledger skill names from a
 * buffered `AgentResult` or `StreamCompleted` event's `metadata`.
 */
export const activatedSkillNamesOfResult = (result: unknown): string[] => {
  if (typeof result !== "object" || result === null) return [];
  const metadata = (result as { metadata?: unknown }).metadata;
  if (typeof metadata !== "object" || metadata === null) return [];
  const names: string[] = [];
  const bootstrap = (metadata as { bootstrapActivatedSkills?: unknown }).bootstrapActivatedSkills;
  if (Array.isArray(bootstrap)) {
    for (const entry of bootstrap) {
      if (typeof entry === "string" && entry.trim().length > 0) names.push(entry);
    }
  }
  const ledger = (metadata as { runLedger?: unknown }).runLedger;
  if (Array.isArray(ledger)) {
    for (const entry of ledger) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        (entry as { kind?: unknown }).kind === "skill-activated" &&
        typeof (entry as { name?: unknown }).name === "string"
      ) {
        names.push((entry as { name: string }).name);
      }
    }
  }
  return capNewestSkills(names);
};

/**
 * Bound a list of rendered `<skill_content>` blocks to {@link MAX_ACTIVATED_SKILLS_BODY_CHARS},
 * keeping the most recently pinned/activated skills first so long sessions never bloat.
 */
export function fitActivatedSkillBlocks<T extends { readonly name: string }>(
  skills: readonly T[],
  render: (skill: T) => string,
  maxChars = MAX_ACTIVATED_SKILLS_BODY_CHARS,
): { readonly kept: readonly T[]; readonly xml: string } {
  const kept: T[] = [];
  const blocks: string[] = [];
  let used = 0;
  // Prefer newest (tail) when capping so recent turn activations are preserved.
  for (let i = skills.length - 1; i >= 0; i--) {
    const skill = skills[i]!;
    const block = render(skill);
    if (kept.length > 0 && used + block.length + 2 > maxChars) continue;
    kept.unshift(skill);
    blocks.unshift(block);
    used += block.length + (blocks.length > 1 ? 2 : 0);
  }
  return { kept, xml: blocks.join("\n\n") };
}
