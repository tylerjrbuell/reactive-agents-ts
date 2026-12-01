import { describe, expect, it } from "bun:test";
import { readAgentImport } from "./agent-import-flow.js";
import { builderDefaults } from "./lab-builder.js";

const DEFAULTS = builderDefaults({ defaultProvider: "anthropic", defaultModel: "" });
const reply = (body: unknown, ok = true) => async () => new Response(JSON.stringify(body), { status: ok ? 200 : 422 });

describe("readAgentImport: the one import flow (Lab header and the panel)", () => {
  it("an old raw cortex-agent-config file loads as before (cortex-lab), record variables included", async () => {
    const r = await readAgentImport(
      "{}",
      DEFAULTS,
      reply({ format: "cortex-lab", fields: { agentName: "old", systemPrompt: "hi {{company}}", variables: { company: "Acme" } }, ignored: [] }),
    );
    if (!r.ok) throw new Error(r.error);
    expect(r.config.agentName).toBe("old");
    expect(r.config.systemPrompt).toBe("hi {{company}}");
    expect(r.config.variables.map((x) => x.name)).toEqual(["company"]);
    expect(r.notes).toEqual([]);
    expect(r.plan).toBeUndefined();
  });

  it("carries the notes of what did not import", async () => {
    const r = await readAgentImport("{}", DEFAULTS, reply({ format: "agent-spec", fields: {}, requiredTools: ["mine"] }));
    if (!r.ok) throw new Error(r.error);
    expect(r.notes.length).toBe(1);
  });

  it("returns the server's error", async () => {
    const r = await readAgentImport("x", DEFAULTS, reply({ error: "not json" }, false));
    expect(r).toEqual({ ok: false, error: "not json" });
  });
});
