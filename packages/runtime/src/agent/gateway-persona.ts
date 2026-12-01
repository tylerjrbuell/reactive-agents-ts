/**
 * Persona handling for trigger-spawned gateway agents (legacy `.withChannels()`
 * trigger path).
 *
 * Channels carries the persona as `TriggerPersona` (it cannot import runtime);
 * this module composes it with the same composer `.withPersona()` uses and
 * checks it at gateway startup with the same validator.
 */
import type { TriggerAgentConfig, TriggerPersona } from "@reactive-agents/channels";
import type { AgentPersona } from "../builder/types.js";
import { composePersonaToSystemPrompt } from "../builder/helpers.js";
import { personaTraits, validatePersona } from "../builder/persona.js";
import type { ChannelsConfig } from "../channels-config.js";

// Drift guard: channels' TriggerPersona and runtime's AgentPersona stay mutually
// assignable, so a field added on one side without the other fails typecheck.
type PersonasAgree = [TriggerPersona] extends [AgentPersona]
  ? [AgentPersona] extends [TriggerPersona]
    ? true
    : false
  : false;
const _personasAgree: PersonasAgree = true;
void _personasAgree;

/** True when `instructions` is the only rendered persona field (`name` is never rendered). */
const isInstructionsOnly = (persona: TriggerPersona): boolean =>
  !persona.role &&
  !persona.background &&
  !persona.tone &&
  !persona.responseStyle &&
  personaTraits(persona).length === 0;

/**
 * Persona text for a gateway agent's prompt. A persona carrying only
 * `instructions` renders them bare (the prompt gateway agents always got);
 * any other field renders the full `.withPersona()` composition.
 */
const gatewayPersonaText = (persona: TriggerPersona): string => {
  if (isInstructionsOnly(persona)) return persona.instructions ?? "";
  return composePersonaToSystemPrompt(persona, persona.name ?? "gateway-agent");
};

/**
 * Prefix prepended to each message a trigger-spawned agent receives:
 * `systemPrompt`, then the persona, then a `---` separator. Empty when the
 * config carries neither.
 *
 * @param agentConfig - Merged trigger agent config from the SessionBridge
 * @returns The prefix, or `""`
 */
export const gatewayAgentPromptPrefix = (
  agentConfig: Pick<TriggerAgentConfig, "systemPrompt" | "persona"> | undefined,
): string => {
  const parts: string[] = [];
  if (agentConfig?.systemPrompt) parts.push(agentConfig.systemPrompt);
  const personaText = agentConfig?.persona ? gatewayPersonaText(agentConfig.persona) : "";
  if (personaText) parts.push(personaText);
  return parts.length > 0 ? `${parts.join("\n\n")}\n\n---\n\n` : "";
};

/**
 * Check every persona the trigger path will compose: `defaultAgent.persona`
 * and each `triggers[].agent.persona`. Throws `PersonaOptionError` naming the
 * config site, so a bad value fails at `start()` instead of reaching a prompt.
 *
 * @param channelsConfig - The `.withChannels()` config, if any
 */
export const validateGatewayPersonas = (channelsConfig: ChannelsConfig | undefined): void => {
  if (!channelsConfig) return;
  const fallback = channelsConfig.defaultAgent?.persona;
  if (fallback) validatePersona(fallback, "withChannels().defaultAgent.persona");
  for (const trigger of channelsConfig.triggers ?? []) {
    const persona = trigger.agent.persona;
    if (persona) validatePersona(persona, `withChannels().triggers["${trigger.id}"].agent.persona`);
  }
};
