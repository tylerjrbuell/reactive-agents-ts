// Run: bun test packages/runtime/tests/persona-traits-response-style.test.ts --timeout 20000
//
// Pins persona `traits` and `responseStyle` (2026-12-01): the renderer lines and
// their order, the typed `.withPersona()` refusal, schema validation, and that
// both fields survive toConfig/fromConfig, agentConfigToSource, the Agent Spec
// export/import and the `.withAgentTool` sub-agent persona.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  ReactiveAgents,
  PersonaOptionError,
  errorContext,
  type AgentConfig,
  type AgentPersona,
} from "../src/index.js";
import { composePersonaToSystemPrompt } from "../src/builder/helpers.js";
import { agentConfigFromJSON, agentConfigToBuilder } from "../src/agent-config.js";
import { agentConfigToSource } from "../src/builder/config-source.js";
import { agentConfigFromAgentSpec, agentConfigToAgentSpec } from "../src/agent-spec.js";
import { localAgentPersona } from "../src/builder/build-effect/local-agent-tools.js";

const PERSONA: AgentPersona = {
  role: "Reviewer",
  tone: "direct",
  traits: [" curious ", "", "skeptical", "   "],
  responseStyle: "bullet-points",
};

/** A persona as an untyped (plain JS / JSON) caller would pass it. */
const untyped = (value: unknown): AgentPersona => value as AgentPersona;

/** Run `fn`, expect a PersonaOptionError, return it. */
const personaError = (fn: () => unknown): PersonaOptionError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof PersonaOptionError) return e;
    throw e;
  }
  return expect.unreachable("expected PersonaOptionError");
};

describe("persona renderer", () => {
  it("emits Traits then Response style after Tone; traits trimmed, empties dropped", () => {
    expect(composePersonaToSystemPrompt(PERSONA, "a")).toBe(
      "Role: Reviewer\n\nTone: direct\n\nTraits: curious, skeptical\n\nResponse style: bullet-points",
    );
  });

  it("omits both lines when absent or when every trait is blank", () => {
    expect(composePersonaToSystemPrompt({ role: "R" }, "a")).toBe("Role: R");
    expect(composePersonaToSystemPrompt({ role: "R", traits: ["", "  "] }, "a")).toBe("Role: R");
  });
});

describe(".withPersona() validation", () => {
  it("rejects an unknown responseStyle with the accepted values", () => {
    const bad = untyped({ role: "R", responseStyle: "haiku" });
    const e = personaError(() => ReactiveAgents.create().withPersona(bad));
    expect(e.field).toBe("responseStyle");
    expect(e.message).toContain("'haiku'");
    expect(e.message).toContain('"prose", "bullet-points", "structured"');
    expect(errorContext(e).details).toEqual({ field: "responseStyle" });
  });

  it("rejects a comma-joined traits string (array only)", () => {
    const bad = untyped({ traits: "curious, direct" });
    expect(personaError(() => ReactiveAgents.create().withPersona(bad)).field).toBe("traits");
  });

  it("rejects a bad sub-agent persona at withAgentTool", () => {
    const bad = untyped({ responseStyle: "verse" });
    const e = personaError(() =>
      ReactiveAgents.create().withAgentTool("helper", { name: "helper", persona: bad }),
    );
    expect(e.message).toContain('withAgentTool("helper").persona');
  });

  it("the config schema refuses an unknown responseStyle", () => {
    const json = JSON.stringify({ name: "a", provider: "test", persona: { responseStyle: "haiku" } });
    expect(() => agentConfigFromJSON(json)).toThrow();
  });
});

describe("round-trips", () => {
  const persona = { role: "Reviewer", traits: ["curious", "skeptical"], responseStyle: "structured" } as const;
  const config: AgentConfig = { name: "persona-rt", provider: "test", persona };

  it("toConfig() keeps both fields and fromConfig() restores them", async () => {
    const out = ReactiveAgents.create().withName("persona-rt").withPersona(persona).toConfig();
    expect(out.persona).toEqual(persona);
    expect((await agentConfigToBuilder(config)).toConfig().persona).toEqual(persona);
  });

  it("agentConfigToSource prints both fields into withPersona", () => {
    const source = agentConfigToSource(config, { format: "expression", build: false });
    expect(source).toContain('"curious"');
    expect(source).toContain('"skeptical"');
    expect(source).toContain('responseStyle: "structured"');
  });

  it("Agent Spec export renders the lines and import restores the persona", () => {
    const doc = agentConfigToAgentSpec(config);
    expect(doc.system_prompt).toContain("Traits: curious, skeptical\nResponse style: structured");
    const back = Effect.runSync(agentConfigFromAgentSpec(JSON.parse(JSON.stringify(doc))));
    expect(back.config.persona).toEqual(persona);
    expect(back.config.systemPrompt).toBeUndefined();
  });
});

describe("withAgentTool sub-agent persona", () => {
  it("passes traits and responseStyle through and interpolates role", () => {
    const out = localAgentPersona(
      { role: "Reviewer for {{repo}}", tone: "dry", traits: ["exact"], responseStyle: "prose" },
      { repo: "ra/ts" },
    );
    expect(out).toEqual({ role: "Reviewer for ra/ts", tone: "dry", traits: ["exact"], responseStyle: "prose" });
  });
});
