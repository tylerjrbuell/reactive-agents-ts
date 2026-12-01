/**
 * An agent saved without a model exports the same TypeScript from the Saved agents card, the
 * panel and the Lab header: the missing model is filled the way the edit form fills it.
 */
import { describe, it, expect } from "bun:test";
import { fetchAgentFile, fetchAgentSource } from "./agent-export.js";
import { seededModel, withDefaultModel, type ModelsLoader } from "./export-model.js";
import { builderConfigFromAgent, builderDefaults, type BuilderAgentConfig } from "./lab-builder.js";
import { defaultConfig, type AgentConfig } from "./types/agent-config.js";

const opt = (value: string) => ({ value, label: value });
const LISTED = { options: [opt("m-first"), opt("m-default")], default: "m-default" };
const load: ModelsLoader = async () => LISTED;

describe("seededModel", () => {
  it("prefers the listed framework default, else the first model, else empty", () => {
    expect(seededModel(LISTED)).toBe("m-default");
    expect(seededModel({ options: LISTED.options, default: "unlisted" })).toBe("m-first");
    expect(seededModel({ options: [] })).toBe("");
  });
});

describe("withDefaultModel", () => {
  it("fills a missing model and leaves a named one alone", async () => {
    const bare: AgentConfig = { ...defaultConfig(), provider: "anthropic", model: "" };
    expect((await withDefaultModel(bare, load)).model).toBe("m-default");
    expect((await withDefaultModel({ ...bare, model: "mine" }, load)).model).toBe("mine");
  });

  it("keeps the config when the models cannot be listed", async () => {
    const bare: AgentConfig = { ...defaultConfig(), provider: "anthropic", model: "" };
    expect((await withDefaultModel(bare, async () => ({ options: [], error: "down" }))).model).toBe("");
    expect((await withDefaultModel(bare, async () => { throw new Error("x"); })).model).toBe("");
  });
});

describe("export entry points for an agent saved without a model", () => {
  const DEFAULTS: BuilderAgentConfig = builderDefaults({ defaultProvider: "anthropic", defaultModel: "" });
  const SAVED = { provider: "anthropic", tools: [] } as unknown as AgentConfig;
  const bodyOf = async (config: AgentConfig, name: string) => {
    let body: unknown;
    await fetchAgentSource(config, name, async (_u, init) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ source: "x" }));
    }, false, load);
    return body as Record<string, unknown>;
  };

  it("card, panel and header send byte-equal bodies, all naming the default model", async () => {
    const card = await bodyOf(SAVED, "Bot");
    // The panel already seeded the model before its Export opened; the header holds the normalized config.
    const panelConfig = { ...builderConfigFromAgent(DEFAULTS, SAVED), model: "m-default" } as AgentConfig;
    const panel = await bodyOf(panelConfig, "Bot");
    const header = await bodyOf(builderConfigFromAgent(DEFAULTS, SAVED) as AgentConfig, "Bot");
    expect(card.model).toBe("m-default");
    expect(JSON.stringify(panel)).toBe(JSON.stringify(card));
    expect(JSON.stringify(header)).toBe(JSON.stringify(card));
  });

  it("the agent file export fills the model the same way", async () => {
    let body: Record<string, unknown> = {};
    await fetchAgentFile(SAVED, "Bot", async (_u, init) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ document: {} }));
    }, false, load);
    expect(body.model).toBe("m-default");
  });
});
