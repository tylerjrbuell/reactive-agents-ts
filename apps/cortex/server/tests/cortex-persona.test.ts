import { describe, expect, it } from "bun:test";
import type { PersonaConfig } from "@reactive-agents/runtime";
import { cortexParamsToAgentConfig as cortexToAgentConfig } from "../services/cortex-to-agent-config.js";
import { agentConfigToCortexFields as agentConfigToCortex } from "../services/agent-config-to-cortex.js";
import { normalizeCortexAgentConfig } from "../services/cortex-agent-config.js";
import { parseCortexPersona, peelLegacyInstructions, splitTraits } from "../services/cortex-persona.js";

const LAB_PERSONA = {
  enabled: true,
  name: "Ada",
  role: "analyst",
  background: "ten years in ops",
  instructions: "Cite sources.",
  tone: "formal",
  traits: ["a", "b"],
  responseStyle: "prose",
} as const;

const FRAMEWORK_PERSONA: PersonaConfig = {
  name: "Ada",
  role: "analyst",
  background: "ten years in ops",
  instructions: "Cite sources.",
  tone: "formal",
  traits: ["a", "b"],
  responseStyle: "prose",
};

const base = { provider: "test", model: "m" } as const;

describe("Lab persona is one-to-one with the framework persona", () => {
  it("forward: every field lands as is, traits stays a list, instructions is untouched", () => {
    const { persona } = cortexToAgentConfig({ ...base, persona: LAB_PERSONA });
    expect(persona).toEqual(FRAMEWORK_PERSONA);
  });

  it("reverse: every field comes back, nothing is split out of instructions", () => {
    const cortex = agentConfigToCortex(cortexToAgentConfig({ ...base, persona: LAB_PERSONA }));
    expect(cortex.fields.persona).toEqual(LAB_PERSONA);
  });

  it("an old file with traits and style joined into instructions loads as a list and a style", () => {
    const old = { ...cortexToAgentConfig(base), persona: { role: "r", instructions: "clever,proactive\nResponse style: prose" } };
    const persona = agentConfigToCortex(old).fields.persona as Record<string, unknown>;
    expect(persona.traits).toEqual(["clever", "proactive"]);
    expect(persona.responseStyle).toBe("prose");
    expect(persona.instructions).toBe("");
  });

  it("saved Lab config with traits as a comma string loads as a list", () => {
    const out = normalizeCortexAgentConfig({ persona: { enabled: true, traits: "clever, proactive", responseStyle: "bullet-points" } });
    expect(out.persona).toEqual({ enabled: true, traits: ["clever", "proactive"], responseStyle: "bullet-points" });
  });

  it("a new persona never emits a joined Response style line", () => {
    const { persona } = cortexToAgentConfig({ ...base, persona: { enabled: true, traits: ["x"], responseStyle: "structured" } });
    expect(persona?.instructions).toBeUndefined();
    expect(persona?.traits).toEqual(["x"]);
  });

  it("omits the persona when off or empty", () => {
    expect(cortexToAgentConfig({ ...base, persona: { enabled: false, role: "r" } }).persona).toBeUndefined();
    expect(cortexToAgentConfig({ ...base, persona: { enabled: true } }).persona).toBeUndefined();
  });
});

describe("cortex-persona helpers", () => {
  it("splitTraits trims, drops blanks and splits a string", () => {
    expect(splitTraits(" a , ,b\nc")).toEqual(["a", "b", "c"]);
    expect(splitTraits([" a ", "", "b"])).toEqual(["a", "b"]);
  });

  it("peelLegacyInstructions leaves a persona that has its own traits or style alone", () => {
    const p = { instructions: "keep\nResponse style: prose", traits: ["t"] };
    expect(peelLegacyInstructions(p)).toBe(p);
  });

  it("parseCortexPersona drops a response style the framework would reject", () => {
    expect(parseCortexPersona({ responseStyle: "bullets" })?.responseStyle).toBeUndefined();
  });
});
