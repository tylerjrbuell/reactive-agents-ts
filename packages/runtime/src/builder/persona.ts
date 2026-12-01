/**
 * Persona shape shared by the builder, `AgentConfig` and the Agent Spec export:
 * the config schema, the accepted response styles, trait normalization and the
 * `.withPersona()` validation. `AgentPersona` (builder/types.ts) is the builder
 * option type; the compile-time guard below keeps it covering the schema.
 */
import { Schema } from "effect";
import { PersonaOptionError } from "../errors.js";
import type { AgentPersona } from "./types.js";

/** Accepted `persona.responseStyle` values, in display order. */
export const PERSONA_RESPONSE_STYLES = ["prose", "bullet-points", "structured"] as const;

/** How the agent formats its replies: `"prose"`, `"bullet-points"` or `"structured"`. */
export type PersonaResponseStyle = (typeof PERSONA_RESPONSE_STYLES)[number];

/** Persona block of `AgentConfig` (and of each `agentTools[].agent`). */
export const PersonaConfigSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  background: Schema.optional(Schema.String),
  instructions: Schema.optional(Schema.String),
  tone: Schema.optional(Schema.String),
  traits: Schema.optional(Schema.Array(Schema.String)),
  responseStyle: Schema.optional(Schema.Literal(...PERSONA_RESPONSE_STYLES)),
});

export type PersonaConfig = Schema.Schema.Type<typeof PersonaConfigSchema>;

// Drift guard: every schema key exists on AgentPersona with a compatible type.
type PersonaCovers = keyof PersonaConfig extends keyof AgentPersona
  ? PersonaConfig extends Pick<AgentPersona, keyof PersonaConfig> ? true : false
  : false;
const _personaCovers: PersonaCovers = true;
void _personaCovers;

/** Traits as rendered: trimmed, empty entries dropped, order kept. */
export const personaTraits = (persona: Pick<AgentPersona, "traits">): readonly string[] =>
  (persona.traits ?? []).map((t) => t.trim()).filter((t) => t.length > 0);

/**
 * Check the persona fields the type system cannot hold for untyped callers
 * (plain JS, JSON-built objects). Throws `PersonaOptionError` naming the field
 * and the accepted values, so a bad value fails at the call, not in a prompt.
 *
 * @param persona - The persona passed to `.withPersona()` or `withAgentTool()`
 * @param where - Call site named in the message, e.g. `withPersona` or `withAgentTool("x").persona`
 */
export const validatePersona = (persona: AgentPersona, where: string): void => {
  const traits: unknown = persona.traits;
  if (traits !== undefined && !(Array.isArray(traits) && traits.every((t) => typeof t === "string"))) {
    throw new PersonaOptionError({
      field: "traits",
      message: `${where}: traits must be an array of strings, e.g. ["curious", "direct"].`,
    });
  }
  const style: unknown = persona.responseStyle;
  if (style !== undefined && !PERSONA_RESPONSE_STYLES.some((s) => s === style)) {
    throw new PersonaOptionError({
      field: "responseStyle",
      message:
        `${where}: responseStyle '${String(style)}' is not accepted; ` +
        `use one of ${PERSONA_RESPONSE_STYLES.map((s) => `"${s}"`).join(", ")}.`,
    });
  }
};
