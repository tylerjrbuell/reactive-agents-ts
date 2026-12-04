// Run: bun test packages/runtime/tests/seam-run-started-config-snapshot.test.ts --timeout 20000
//
// With Cortex reporting on, the message sent to Cortex for this agent's own
// `AgentStarted` carries `event.config.snapshot`: the builder as AgentConfig
// JSON (the `toConfig()` serializer), secret free and capped at 64 KB.
//
// Pins:
//   S1 — Cortex on: the AgentStarted Cortex receives has config.snapshot with
//        the agent's real setup; existing config keys (mechanisms, builder) stay.
//   S2 — Cortex off: the bus AgentStarted has no snapshot (bus never carries it).
//   S3 — round trip: the snapshot reloads through the agent-file loader to the
//        same tools, memory, persona, system prompt, guardrails, MCP servers,
//        workspace.
//   S4 — secret sentinel: an MCP env value, a header value and a secret-keyed
//        string never appear anywhere in what Cortex receives.
//   S5 — cap: an oversized snapshot is clipped under 64 KB with snapshotTruncated.
//   S6 — only the agent's own AgentStarted is enriched (another agentId is not).
//
// Red-on-cut: drop the `withRunConfigSnapshot` call in src/cortex-reporter.ts
// -> S1 red; drop `redactSecrets` in buildRunConfigSnapshot -> S4 red; drop the
// clipping loop -> S5 red; drop the agentId check -> S6 red.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReactiveAgents } from "../src/builder.js";
import { agentConfigFromJSON, agentConfigToBuilder } from "../src/agent-config.js";
import {
  RUN_CONFIG_SNAPSHOT_CAP,
  buildRunConfigSnapshot,
  withRunConfigSnapshot,
} from "../src/builder/build-effect/run-config-snapshot.js";
import type { BuilderStateForSerialization } from "../src/builder/to-config.js";

const WORKSPACE = mkdtempSync(join(tmpdir(), "snapshot-ws-"));
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true }));

const ENV_SECRET ="sk-live-envsecret-1234567890abcdef";
const HEADER_SECRET = "Bearer hdr-secret-0987654321fedcba";
const KEY_SECRET = "gw-webhook-secret-abcdef123456";

/** A Cortex ingest endpoint that records every message it receives. */
const startIngest = () => {
  const messages: Array<{ readonly raw: string; readonly msg: { event: { _tag: string; config?: Record<string, unknown> } } }> = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("ws only", { status: 400 })),
    websocket: {
      message: (_ws, data) => {
        const raw = String(data);
        messages.push({ raw, msg: JSON.parse(raw) });
      },
    },
  });
  return { messages, server, url: `http://127.0.0.1:${server.port}` };
};

const started = (ingest: ReturnType<typeof startIngest>) =>
  ingest.messages.filter((m) => m.msg.event._tag === "AgentStarted");

const waitFor = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50));
};

/** `mcp: true` adds two MCP servers carrying secrets; build() would connect them, so use it on unbuilt builders. */
const configured = (url: string | undefined, mcp = false) => {
  const base = ReactiveAgents.create()
    .withName("snapshot-agent")
    .withProvider("test")
    .withTestScenario([{ text: "done" }])
    .withSystemPrompt("You are the snapshot agent.")
    .withPersona({ name: "Snap", role: "tester" })
    .withMemory("2")
    .withGuardrails({ injection: true })
    .withTools({ workspace: WORKSPACE, allowedTools: ["file-read"] });
  const b = mcp ? withSecretMcp(base) : base;
  return url ? b.withCortex(url) : b;
};

/** The builder's own state, as the serializer reads it (the builder's fields are private). */
const stateOf = (b: ReturnType<typeof configured>): BuilderStateForSerialization =>
  b as unknown as BuilderStateForSerialization;

const withSecretMcp =(base: ReturnType<typeof ReactiveAgents.create>) =>
  base
    .withMCP({
      name: "demo",
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      env: { DEMO_TOKEN: ENV_SECRET },
    })
    .withMCP({
      name: "remote",
      transport: "streamable-http",
      endpoint: "https://mcp.example.test/rpc",
      headers: { Authorization: HEADER_SECRET },
    });

describe("seam: run-started config snapshot (Cortex only)", () => {
  it("S1: Cortex receives the snapshot beside the existing config keys", async () => {
    const ingest = startIngest();
    try {
      const agent = await configured(ingest.url).build();
      await agent.run("hello");
      await waitFor(() => started(ingest).length > 0);
      const [first] = started(ingest);
      expect(first).toBeDefined();
      const config = first!.msg.event.config!;
      expect(config["mechanisms"]).toBeDefined();
      expect(config["builder"]).toBeDefined();
      expect(config["snapshotTruncated"]).toBeUndefined();
      const snapshot = config["snapshot"] as Record<string, unknown>;
      expect(snapshot["systemPrompt"]).toBe("You are the snapshot agent.");
      expect((snapshot["tools"] as Record<string, unknown>)["workspace"]).toBe(WORKSPACE);
      expect(snapshot).toEqual(JSON.parse(JSON.stringify(configured(undefined).toConfig())));
    } finally {
      ingest.server.stop(true);
    }
  });

  it("S3/S4: the snapshot reloads to the same setup and holds no MCP secret", async () => {
    const { snapshot } = buildRunConfigSnapshot(stateOf(configured(undefined, true)));
    const text = JSON.stringify(snapshot);
    expect(text).not.toContain(ENV_SECRET);
    expect(text).not.toContain(HEADER_SECRET);
    expect(text).toContain("[redacted:");
    const reloaded = (await agentConfigToBuilder(agentConfigFromJSON(text))).toConfig();
    const original = configured(undefined, true).toConfig();
    expect(reloaded.systemPrompt).toBe(original.systemPrompt);
    expect(reloaded.persona).toEqual(original.persona);
    expect(reloaded.memory).toEqual(original.memory);
    expect(reloaded.guardrails).toEqual(original.guardrails);
    expect(reloaded.tools).toEqual(original.tools);
    expect(reloaded.tools?.workspace).toBe(WORKSPACE);
    expect(reloaded.mcpServers?.map((s) => s.name)).toEqual(["demo", "remote"]);
    expect(reloaded.mcpServers).toEqual(original.mcpServers);
  });

  it("S2: Cortex off: the bus AgentStarted carries no snapshot", async () => {
    const agent = await configured(undefined).build();
    const seen: Array<Record<string, unknown> | undefined> = [];
    const unsubscribe = await agent.subscribe((e) => {
      if (e._tag === "AgentStarted") seen.push(e.config);
    });
    try {
      await agent.run("hello");
    } finally {
      unsubscribe();
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.["snapshot"]).toBeUndefined();
    expect(seen[0]?.["mechanisms"]).toBeDefined();
  });

  it("S4: a secret-keyed string is redacted, its key kept", () => {
    const state = stateOf(configured(undefined));
    state._gatewayOptions = {
      webhooks: [{ path: "/hook", adapter: "generic", secret: KEY_SECRET }],
    };
    const { snapshot } = buildRunConfigSnapshot(state);
    const text = JSON.stringify(snapshot);
    expect(text).not.toContain(KEY_SECRET);
    expect(text).not.toContain(ENV_SECRET);
    expect(text).not.toContain(HEADER_SECRET);
    expect(text).toContain("\"secret\"");
  });

  it("S5: an oversized snapshot is clipped under the cap and marked", () => {
    const state = stateOf(configured(undefined, true));
    state._systemPrompt = "x".repeat(RUN_CONFIG_SNAPSHOT_CAP * 2);
    const fields = buildRunConfigSnapshot(state);
    expect(fields.snapshotTruncated).toBe(true);
    expect(JSON.stringify(fields.snapshot).length).toBeLessThanOrEqual(RUN_CONFIG_SNAPSHOT_CAP);
    expect(fields.snapshot.systemPrompt).toBeUndefined();
    expect(fields.snapshot.mcpServers).toBeDefined();
  });

  it("S6: only this agent's own AgentStarted is enriched", () => {
    const fields = { snapshot: { name: "a" } } as const;
    const own = { _tag: "AgentStarted", agentId: "a-1", config: { mechanisms: {} } };
    const other = { _tag: "AgentStarted", agentId: "sub-1", config: { mechanisms: {} } };
    const unrelated = { _tag: "TaskCreated", agentId: "a-1" };
    const enriched: { readonly config?: Readonly<Record<string, unknown>> } = withRunConfigSnapshot(own, "a-1", fields);
    expect(enriched.config).toEqual({ mechanisms: {}, snapshot: { name: "a" } });
    expect(withRunConfigSnapshot(other, "a-1", fields)).toBe(other);
    expect(withRunConfigSnapshot(unrelated, "a-1", fields)).toBe(unrelated);
  });
});
