import type { AssemblyCtx } from "../assembly-ctx.js";
import { pushStage, recordContextParts, type ContextPartTrace } from "../trace.js";
import { buildEnvironmentContext, buildToolReference, buildRules } from "../../context/context-engine.js";
import { buildSystemPrompt } from "../../kernel/capabilities/attend/context-utils.js";
import type { ToolSchema, ToolParamSchema } from "../../kernel/capabilities/attend/tool-formatting.js";
import { resolveHarnessConfig } from "../../harness-config.js";
import { hasUnloadedActivatableSkills } from "../../kernel/state/skills-context.js";

/**
 * Narrow an unknown schema list to `ToolSchema[]` without `any`. Schemas arrive
 * as `unknown[]` (the AssemblyInput boundary); coerce here before handing them
 * to the typed tool formatters. Entries lacking a string `name` are dropped; a
 * missing/non-array `parameters` becomes `[]` so minimal schemas can't crash the
 * tier-adaptive formatters.
 */
function toToolSchemas(raw: readonly unknown[]): readonly ToolSchema[] {
  const out: ToolSchema[] = [];
  for (const s of raw) {
    if (!s || typeof s !== "object") continue;
    const rec = s as Record<string, unknown>;
    if (typeof rec.name !== "string") continue;
    const parameters: readonly ToolParamSchema[] = Array.isArray(rec.parameters)
      ? (rec.parameters as readonly ToolParamSchema[])
      : [];
    out.push({
      name: rec.name,
      description: typeof rec.description === "string" ? rec.description : "",
      parameters,
    });
  }
  return out;
}

/**
 * Assemble the system prompt: Environment block + persona + tool reference
 * (+ skills + optional RULES). It carries no per-turn text (no goal), so it is
 * byte-immutable across the iterations and chat turns of a run.
 *
 * Ported from legacy `buildStaticContext`/`buildSystemPrompt` (which curate()
 * supplied and the RA_ASSEMBLY flip dropped when project() became default):
 *  - Environment (date/time/timezone/platform) — ALWAYS injected; without it
 *    agents hallucinate stale dates on date-sensitive tasks.
 *  - Persona — the custom system prompt when set, else the tier-adaptive default
 *    from `buildSystemPrompt` (carries the "Think step by step" CoT instruction
 *    the reactive contract depends on). project() previously pushed only a custom
 *    prompt, dropping the CoT persona entirely on unset runs.
 *  - Tool reference — the tier-adaptive in-prompt tool disclosure (names-only /
 *    compact / full, with a "Required tools (call these)" grouping for local).
 *    Native FC passes tools via the FC `tools` field, but weak-FC local models
 *    benefit from seeing them in-prompt too (small-model-uplift mission).
 *  - RULES — ported gated by the SAME `RA_LAZY_TOOLS=0` opt-in as legacy
 *    (verbose ReAct guidance; lazy by default).
 */
export const systemPromptStage = (c: AssemblyCtx): AssemblyCtx => {
  const h = c.harness ?? resolveHarnessConfig();
  // Each part is recorded with its section as it is built (context attribution,
  // §8): `parts` is the rendered order, `named` the same texts labelled.
  const parts: string[] = [];
  const named: ContextPartTrace[] = [];
  const add = (section: ContextPartTrace["section"], text: string, items?: number): void => {
    parts.push(text);
    named.push(items === undefined ? { section, text } : { section, text, items });
  };
  add("environment", buildEnvironmentContext(c.persona.environmentContext));
  const schemas = toToolSchemas(c.tools.schemas);
  const personaSchemas =
    schemas.length > 0
      ? schemas
      : c.toolsWithheld === true && c.tools.withheldFromSchemas !== undefined
        ? toToolSchemas(c.tools.withheldFromSchemas)
        : schemas;
  // Persona: custom prompt if set, else tier-adaptive default (incl. CoT).
  // F6: pass real tool availability so a zero-tool run does not receive tool
  // doctrine it cannot act on. On a withheld answer turn, `personaSchemas` keeps
  // the run's tool persona/orientation stable so the cached prefix does not bust.
  const orientation =
    personaSchemas.length > 0 && ((c.tools.lazyServers?.length ?? 0) > 0 || c.tools.hasDeferredTools === true)
      ? {
          schemas: personaSchemas,
          ...(c.tools.lazyServers ? { lazyServers: c.tools.lazyServers } : {}),
          ...(c.tools.hasDeferredTools !== undefined ? { hasDeferredTools: c.tools.hasDeferredTools } : {}),
        }
      : undefined;
  add(
    "persona",
    buildSystemPrompt("", c.persona.system || undefined, c.capability.tier, personaSchemas.length > 0, orientation),
  );
  // Dialect-blindness fix (2026-08-05): a native-FC model reads its tools from
  // the FC `tools` array — the in-prompt tool reference is a redundant SECOND
  // copy (a fixed token tax, worst on capable cloud models). Emit it ONLY for
  // text-parse / weak-FC models, where the prompt is the tools' only channel.
  // Gate: scripts/check-dialect-aware.sh
  if (c.capability.dialect !== "native-fc") {
    add(
      "tool-index",
      buildToolReference(
        "",
        schemas,
        c.tools.requiredTools,
        c.tools.detail,
        c.capability.tier,
        h.compactCallConstraints === true,
      ),
    );
  }
  // ── Skills section — the run's catalog and pinned procedures ──
  // Renders in the cached system prefix and is frozen for the run: an
  // `activate-skill` call delivers its body as a tool result, never here, so
  // these bytes do not change when a skill activates (skills spec §5). This
  // section is dialect-independent: native-FC models get tools via the FC
  // array but have no other skills channel. The header names `activate-skill`
  // only when at least one skill is still unloaded (hasUnloadedActivatableSkills);
  // when every skill is already pinned as <skill_content> it would only send the
  // model to re-load what it has. The tool surface keeps hasActivatableSkills.
  if (c.skillsContext?.activatedXml || c.skillsContext?.catalogXml) {
    const skillParts: string[] = [
      hasUnloadedActivatableSkills(c.skillsContext)
        ? "\nSkills: call `activate-skill` only when a task directly needs that specific skill."
        : "\n## Skills (procedural instructions — follow these)",
    ];
    if (c.skillsContext.catalogXml) {
      skillParts.push(c.skillsContext.catalogXml);
    }
    if (c.skillsContext.activatedXml) {
      skillParts.push(c.skillsContext.activatedXml);
    }
    add("skills", skillParts.join("\n"));
  }
  // G7: the `Goal:` line is NOT rendered here. A session-chat turn changes the
  // goal, so a Goal line in the system prompt breaks the byte prefix (system,
  // then every prior message) on each turn. It renders in the request tail
  // (`volatile-tail.ts`). Decision: moved always, not only for chat, because a
  // run-constant goal cannot be told from a per-turn one at this stage. Gate:
  // tests/assembly/g7-byte-prefix-stability.test.ts
  // F10: the standing frame and the remaining-steps line used to be pushed
  // here. They change every iteration, and everything in this string is inside
  // Anthropic's cached system block, so emitting them here invalidated the
  // system cache breakpoint (and both breakpoints after it) on every turn —
  // measured cacheRead 0 on the default kernel path. They now render in
  // `volatile-tail.ts`, after the last breakpoint. Do not move them back.
  // Gate: scripts/check-volatile-placement.sh
  if (h.verboseRules) {
    add("other", buildRules(schemas, c.tools.requiredTools, c.capability.tier));
  }
  const systemPrompt = parts.join("\n");
  return {
    ...c,
    systemPrompt,
    trace: recordContextParts(pushStage(c.trace, "systemPrompt", "env+persona+tools"), named),
  };
};
