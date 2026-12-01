import { describe, expect, test } from "bun:test";
import { defaultConfig, hydrateAgentConfig, personaFrom } from "./types/agent-config.js";

describe("personaFrom", () => {
  test("a stored persona with traits as a comma string loads as a list over the defaults", () => {
    const p = personaFrom({ enabled: true, role: "r", traits: "clever, proactive", responseStyle: "prose" });
    expect(p.traits).toEqual(["clever", "proactive"]);
    expect(p.name).toBe("");
    expect(p.background).toBe("");
    expect(p.instructions).toBe("");
  });

  test("an old file's joined instructions peel into traits and a response style", () => {
    const p = personaFrom({ role: "r", instructions: "clever,proactive\nResponse style: prose" });
    expect(p).toMatchObject({ role: "r", instructions: "", traits: ["clever", "proactive"], responseStyle: "prose" });
  });

  test("instructions with their own traits or no style line are kept", () => {
    expect(personaFrom({ instructions: "Cite sources.", traits: ["a"] }).instructions).toBe("Cite sources.");
    expect(personaFrom({ instructions: "x\nResponse style: prose", traits: ["a"] }).instructions).toBe("x\nResponse style: prose");
  });

  test("hydrateAgentConfig and the default carry all seven fields", () => {
    expect(Object.keys(defaultConfig().persona).sort()).toEqual(
      ["background", "enabled", "instructions", "name", "responseStyle", "role", "tone", "traits"],
    );
    expect(hydrateAgentConfig({ persona: { enabled: true, traits: ["a"] } }).persona.traits).toEqual(["a"]);
  });
});
