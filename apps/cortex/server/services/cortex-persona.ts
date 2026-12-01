/**
 * The Lab persona, one-to-one with the framework `AgentPersona` (`PersonaConfig`):
 * name, role, background, instructions, tone, traits (a list) and responseStyle.
 *
 * The only place that reads a persona from an untyped source (request body, saved
 * config, agent file) and the only place that maps it to the framework shape, so the
 * desk run, chat, gateway and export paths cannot disagree. Older data is accepted on
 * read and never written back: traits as one comma string, and files that joined traits
 * and the response style into `instructions` ({@link peelLegacyInstructions}).
 */
import { PERSONA_RESPONSE_STYLES, type PersonaConfig } from "@reactive-agents/runtime";

/** A Lab persona as it arrives from the UI, a saved config or a chat body. */
export interface CortexPersonaParams {
  readonly enabled?: boolean | undefined;
  readonly name?: string | undefined;
  readonly role?: string | undefined;
  readonly background?: string | undefined;
  readonly instructions?: string | undefined;
  readonly tone?: string | undefined;
  /** A list; a legacy comma-separated string is still accepted on read. */
  readonly traits?: readonly string[] | string | undefined;
  /** `prose`, `bullet-points` or `structured`; anything else is dropped. */
  readonly responseStyle?: string | undefined;
}

/** A persona the Lab holds: every field resolved to the framework's types. */
export interface CortexPersona extends PersonaConfig {
  readonly enabled: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const LEGACY_STYLE = /^(?:([\s\S]*)\n)?Response style: (prose|bullet-points|structured)$/;

/** Traits as a list: an array is trimmed and emptied of blanks; a comma or newline string is split. */
export function splitTraits(v: unknown): string[] {
  const parts = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\n]/) : [];
  return parts.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter((x) => x.length > 0);
}

/**
 * An older file's persona, where `instructions` carried the traits and a trailing
 * `Response style: x` line: traits and response style peeled back out. A persona that
 * already has `traits` or `responseStyle`, or whose instructions have no such line, is returned as is.
 */
export function peelLegacyInstructions(p: Record<string, unknown>): Record<string, unknown> {
  const m = typeof p.instructions === "string" ? LEGACY_STYLE.exec(p.instructions) : null;
  if (!m || p.traits !== undefined || p.responseStyle !== undefined) return p;
  const { instructions: _joined, ...rest } = p;
  return { ...rest, ...(m[1] ? { traits: m[1] } : {}), responseStyle: m[2] };
}

/** Reads a persona from an untyped value; `undefined` when it is not an object. Empty fields are dropped. */
export function parseCortexPersona(raw: unknown): CortexPersona | undefined {
  if (!isObj(raw)) return undefined;
  const traits = splitTraits(raw.traits);
  const style = PERSONA_RESPONSE_STYLES.find((s) => s === text(raw.responseStyle));
  return {
    enabled: raw.enabled !== false,
    ...(text(raw.name) ? { name: text(raw.name) } : {}),
    ...(text(raw.role) ? { role: text(raw.role) } : {}),
    ...(text(raw.background) ? { background: text(raw.background) } : {}),
    ...(text(raw.instructions) ? { instructions: text(raw.instructions) } : {}),
    ...(text(raw.tone) ? { tone: text(raw.tone) } : {}),
    ...(traits.length > 0 ? { traits } : {}),
    ...(style !== undefined ? { responseStyle: style } : {}),
  };
}

/** The framework `persona` for an enabled Lab persona (field for field); `undefined` when off or empty. */
export function personaToConfig(p: CortexPersonaParams | undefined): PersonaConfig | undefined {
  if (p?.enabled !== true) return undefined;
  const { enabled: _on, ...config } = parseCortexPersona(p) ?? { enabled: true };
  return Object.keys(config).length > 0 ? config : undefined;
}
