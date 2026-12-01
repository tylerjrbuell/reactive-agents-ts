// Run: bun run repo test apps/cortex/server/tests/additional-roots.test.ts
//
// Lab "Extra directories" <-> framework `tools.additionalRoots`, one-to-one, on every hop: normalisation,
// params -> AgentConfig, AgentConfig -> Lab fields (agent-file import), exported code, the built agent,
// a chat bound to a saved agent, and the tools-off chat. An agent without the field is unchanged.
import { describe, expect, it } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import type { Static } from "elysia";
import { agentConfigSourceRouter } from "../api/agent-config-source.js";
import { applySchema } from "../db/schema.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { cortexAgentBuilder } from "../services/build-cortex-agent.js";
import { parseCortexAdditionalRoots } from "../services/cortex-additional-roots.js";
import { normalizeCortexAgentConfig } from "../services/cortex-agent-config.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { agentConfigToCortexFields } from "../services/agent-config-to-cortex.js";
import { chatConfigFromSavedAgent } from "../services/chat-agent-binding.js";
import { chatToolLayerParams } from "../services/chat-tool-layer.js";
import { RunConfigBody, runBodyToLaunchParams } from "../api/runs.js";
import { launchParamsToBuildParams } from "../services/runner-service.js";
import { gatewayConfigToBuildParams } from "../services/gateway-process-manager.js";

const ROOTS = [{ path: "/data", access: "read-write" as const }, { path: "~/Downloads" }];

describe("parseCortexAdditionalRoots", () => {
  it("keeps paths as typed, access only when valid, first entry of a repeated path, drops junk", () => {
    expect(
      parseCortexAdditionalRoots([
        { path: " /a ", access: "read-write" },
        { path: "/a", access: "read" },
        { path: "/b", access: "root" },
        { path: "" },
        { access: "read" },
        "/c",
        null,
      ]),
    ).toEqual([{ path: "/a", access: "read-write" }, { path: "/b" }]);
  });

  it("is undefined for a non-array or nothing usable", () => {
    expect(parseCortexAdditionalRoots(undefined)).toBeUndefined();
    expect(parseCortexAdditionalRoots("/a")).toBeUndefined();
    expect(parseCortexAdditionalRoots([])).toBeUndefined();
    expect(parseCortexAdditionalRoots([{ path: "  " }])).toBeUndefined();
  });

  it("normalizeCortexAgentConfig keeps the list and clears an empty one", () => {
    expect(normalizeCortexAgentConfig({ provider: "test", additionalRoots: ROOTS }).additionalRoots).toEqual(ROOTS);
    expect("additionalRoots" in normalizeCortexAgentConfig({ provider: "test", additionalRoots: [] })).toBe(false);
  });
});

describe("Lab -> AgentConfig -> Lab", () => {
  it("tools.additionalRoots is identical to the Lab list, and the reverse", () => {
    const config = cortexParamsToAgentConfig({ provider: "test", additionalRoots: ROOTS });
    expect(config.tools?.additionalRoots).toEqual(ROOTS);
    expect(agentConfigToCortexFields(config).fields.additionalRoots).toEqual(ROOTS);
  });

  it("an agent without the field has no tools block, no field back, and exports no additionalRoots", async () => {
    const config = cortexParamsToAgentConfig({ provider: "test" });
    expect(config.tools).toBeUndefined();
    expect("additionalRoots" in agentConfigToCortexFields(config).fields).toBe(false);
    const app = new Elysia().use(agentConfigSourceRouter(CortexStoreServiceLive(freshDb())));
    const { source } = await exportSource(app, { provider: "test", prompt: "" });
    expect(source).not.toContain("additionalRoots");
  });

  it("an empty tools block does not leak the field into the generic overrides", () => {
    const config = cortexParamsToAgentConfig({ provider: "test", additionalRoots: [{ path: "/data" }] });
    const { fields } = agentConfigToCortexFields(config);
    expect(fields.additionalRoots).toEqual([{ path: "/data" }]);
    expect(JSON.stringify(fields.rawConfig ?? {})).not.toContain("additionalRoots");
  });

  it("exported TypeScript carries .withTools({ ... additionalRoots: [...] })", async () => {
    const app = new Elysia().use(agentConfigSourceRouter(CortexStoreServiceLive(freshDb())));
    const { source } = await exportSource(app, { provider: "test", prompt: "", additionalRoots: ROOTS });
    expect(source).toContain(".withTools(");
    expect(source).toContain("additionalRoots:");
    expect(source).toContain('"/data"');
    expect(source).toContain('"read-write"');
    expect(source).toContain('"~/Downloads"');
  });
});

describe("the built agent", () => {
  it("records the roots absolute (~ expanded, access defaulted) in toConfig", async () => {
    const built = (await cortexAgentBuilder({ provider: "test", mcpConfigs: [], additionalRoots: ROOTS })).toConfig();
    expect(built.tools?.additionalRoots).toEqual([
      { path: "/data", access: "read-write" },
      { path: join(process.env.HOME ?? homedir(), "Downloads"), access: "read" },
    ]);
  });

  it("a malformed entry fails the build with the framework's plain message, not a silent default", async () => {
    const attempt = cortexAgentBuilder({ provider: "test", mcpConfigs: [], additionalRoots: [{ path: "~bob/x" }] });
    await expect(Promise.resolve(attempt)).rejects.toThrow(/additionalRoots/);
  });
});

describe("every build path reads it", () => {
  it("desk run body, gateway saved agent and a bound chat all build with the same roots", () => {
    const launch = runBodyToLaunchParams({ prompt: "go", provider: "test", additionalRoots: ROOTS } as Static<typeof RunConfigBody>, undefined);
    expect(launchParamsToBuildParams(launch, "test", []).additionalRoots).toEqual(ROOTS);
    const gateway = gatewayConfigToBuildParams({ agentId: "g", name: "g", config: { provider: "test", additionalRoots: ROOTS }, mcpConfigs: [] });
    expect(gateway.additionalRoots).toEqual(ROOTS);

    const bound = chatConfigFromSavedAgent(
      { agent_id: "a1", name: "Telegram", config: JSON.stringify({ provider: "test", additionalRoots: ROOTS, prompt: "x" }) },
      { maxIterations: 4 },
    );
    expect(bound?.additionalRoots).toEqual(ROOTS);
    expect(chatToolLayerParams(bound ?? {}, true).additionalRoots).toEqual(ROOTS);
  });

  it("a chat can override the saved agent's roots, and an empty list clears them", () => {
    const saved = { agent_id: "a1", name: "A", config: JSON.stringify({ provider: "test", additionalRoots: ROOTS }) };
    const own = chatConfigFromSavedAgent(saved, { additionalRoots: [{ path: "/only" }] });
    expect(chatToolLayerParams(own ?? {}, true).additionalRoots).toEqual([{ path: "/only" }]);
    expect(chatToolLayerParams(normalizeCortexAgentConfig({ ...(own ?? {}), additionalRoots: [] }), true).additionalRoots).toBeUndefined();
  });

  it("a tools-off chat gets no workspace, roots or shell options", () => {
    expect(chatToolLayerParams({ workspace: "/w", additionalRoots: ROOTS, terminalShellOptions: { cwd: "x" } }, false)).toEqual({});
  });
});

function freshDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

async function exportSource(app: { handle: (r: Request) => Promise<Response> }, body: Record<string, unknown>): Promise<{ source: string }> {
  const res = await app.handle(
    new Request("http://localhost/api/agent-config/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { source: string };
}
