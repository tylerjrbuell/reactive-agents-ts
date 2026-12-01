// Run: bun run repo test apps/cortex/server/tests/global-variables.test.ts
//
// Global variables: the layered resolver (supplied > agent default > global > built-in), built-ins with a
// fixed clock, `/api/variables` CRUD with write-only secrets, and where a secret may and may not appear.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { Effect, Layer } from "effect";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "../db/schema.js";
import { getVariableByName, validateVariableInput } from "../db/variable-queries.js";
import { variablesRouter } from "../api/variables.js";
import { templateResolveRouter } from "../api/template-resolve.js";
import { promptTransferRouter } from "../api/prompts-transfer.js";
import { insertPrompt } from "../db/prompt-queries.js";
import { builtinScope, builtinValues } from "../services/builtin-variables.js";
import { resolveLaunchPayload, resolveSecretTokens, resolveTemplate, unresolvedMessage, type VariableScope } from "../services/resolve-template.js";
import { globalsSnapshot, revealMcpSecrets, revealSecrets, runtimeScopes, useVariableDatabase } from "../services/global-variables.js";
import { installProviderKeyStore, ProviderKeyStore } from "../services/provider-key-store.js";
import { clearRevealedSecrets, scrubSecrets, SCRUBBED } from "../services/secret-scrub.js";
import { describeVariableUse, promptVariableNotes, variableRefsOf, variableUsage } from "../services/variable-usage.js";
import { cortexAgentBuilder } from "../services/build-cortex-agent.js";
import { cortexAgentSource } from "../services/cortex-agent-source.js";
import { CortexEventBridge, CortexEventBridgeLive } from "../services/event-bridge.js";
import { CortexIngestService, CortexIngestServiceLive } from "../services/ingest-service.js";

const SECRET = "ghp_SuperSecretValue_0123456789";
const NOW = new Date("2026-03-04T15:07:00Z");

let db: Database;
let dir: string;
beforeEach(() => {
  db = new Database(":memory:");
  applySchema(db);
  dir = mkdtempSync(join(tmpdir(), "cortex-vars-"));
  installProviderKeyStore(new ProviderKeyStore({ dir, env: {} }));
  useVariableDatabase(db);
  clearRevealedSecrets();
});
afterEach(() => {
  useVariableDatabase(null);
  installProviderKeyStore(null);
  clearRevealedSecrets();
  rmSync(dir, { recursive: true, force: true });
});

const app = () => new Elysia().use(variablesRouter(db)).use(templateResolveRouter());
const call = (method: string, path: string, body?: unknown) =>
  app().handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

const scope = (id: string, entries: Record<string, string | number>): VariableScope => ({
  id,
  lookup: (n) => (Object.hasOwn(entries, n) ? { value: entries[n]! } : undefined),
});

describe("resolver precedence", () => {
  const defs = [{ name: "tone", type: "string" as const, required: true, default: "formal" }];

  it("supplied > agent default > global > builtin > unresolved", () => {
    const scopes = [scope("global", { tone: "casual", company: "Acme", date: "G" }), scope("builtin", { date: "B", company: "X", weekday: "Mon" })];
    const r = resolveTemplate({ p: "{{tone}} {{company}} {{date}} {{weekday}} {{nope}}" }, defs, { tone: "pirate" }, scopes);
    expect(r.value.p).toBe("pirate Acme G Mon {{nope}}");
    expect(r.unresolved).toEqual(["nope"]);
    expect(r.resolvedFrom).toEqual({ tone: "supplied", company: "global", date: "global", weekday: "builtin" });
    // agent default beats a global of the same name
    expect(resolveTemplate("{{tone}}", defs, {}, scopes).value).toBe("formal");
    expect(resolveTemplate("{{tone}}", defs, {}, scopes).resolvedFrom).toEqual({ tone: "default" });
  });

  it("a required agent variable with no value or default is satisfied by a global", () => {
    const r = resolveTemplate("{{company}}", [{ name: "company", type: "string", required: true }], {}, [scope("global", { company: "Acme" })]);
    expect(r.value).toBe("Acme");
    expect(r.unresolved).toEqual([]);
  });

  it("passes a global's declared type through", () => {
    const typed: VariableScope = { id: "global", lookup: (n) => (n === "n" ? { value: 3, type: "number" } : undefined) };
    expect(resolveTemplate("{{n}}", [], {}, [typed]).resolvedTypes).toEqual({ n: "number" });
  });

  it("golden: no scopes behaves exactly as before", () => {
    const d = [{ name: "a", type: "string" as const, required: false }, { name: "b", type: "string" as const, required: true }];
    const r = resolveTemplate({ x: "{{a}}|{{b}}|{{c}}|{{secret.k}}" }, d, {});
    expect(r.value.x).toBe("|{{b}}|{{c}}|{{secret.k}}");
    expect(r.unresolved.sort()).toEqual(["b", "c", "secret.k"]);
  });

  it("a global value is inserted literally (no re-expansion of tokens inside it)", () => {
    const r = resolveTemplate("{{a}}", [], {}, [scope("global", { a: "{{secret.k}} $& {{b}}", b: "x" })]);
    expect(r.value).toBe("{{secret.k}} $& {{b}}");
  });

  it("secret tokens never resolve in resolveTemplate, even from a scope that has them", () => {
    const r = resolveTemplate("{{secret.k}}", [], {}, [scope("global", { "secret.k": SECRET, k: SECRET })]);
    expect(r.value).toBe("{{secret.k}}");
    expect(r.unresolved).toEqual(["secret.k"]);
  });

  it("unresolvedMessage calls secrets out separately", () => {
    expect(unresolvedMessage(["a", "secret.k"])).toContain("Unresolved template variable(s): a");
    expect(unresolvedMessage(["secret.k"])).toContain("{{secret.k}}");
  });
});

describe("resolveSecretTokens", () => {
  it("substitutes only secret tokens and reports unknown ones", () => {
    const r = resolveSecretTokens({ h: ["Bearer {{secret.A}}", "{{plain}}", "{{secret.B}}"] }, (n) => (n === "A" ? SECRET : undefined));
    expect(r.value.h).toEqual([`Bearer ${SECRET}`, "{{plain}}", "{{secret.B}}"]);
    expect(r.unresolved).toEqual(["secret.B"]);
    expect(r.revealed).toEqual([SECRET]);
  });
});

describe("built-ins", () => {
  it("are computed from an injected clock and timezone", () => {
    const v = builtinValues({ now: NOW, timezone: "Asia/Tokyo", workspace: "/w", agentName: "Bot" });
    expect(v).toMatchObject({ date: "2026-03-05", time: "00:07", datetime: "2026-03-05 00:07", weekday: "Thursday", timezone: "Asia/Tokyo", workspace: "/w", agentName: "Bot" });
    expect(builtinValues({ now: NOW, timezone: "UTC" }).date).toBe("2026-03-04");
    expect(builtinValues({ now: NOW, timezone: "Not/AZone" }).timezone).not.toBe("Not/AZone");
  });

  it("leave workspace and agentName unresolved when the context has none", () => {
    const r = resolveTemplate("{{workspace}} {{agentName}}", [], {}, [builtinScope({ now: NOW })]);
    expect(r.unresolved.sort()).toEqual(["agentName", "workspace"]);
  });
});

describe("validateVariableInput", () => {
  const ok = (input: Parameters<typeof validateVariableInput>[0], others: string[] = []) => validateVariableInput(input, undefined, others);

  it("accepts identifiers and rejects bad names, built-in names and collisions", () => {
    expect(ok({ name: "company", value: "x" }).ok).toBe(true);
    for (const n of ["", "1a", "has space", "dot.ed", "x".repeat(65), "date", "agentName", "secret"]) expect(ok({ name: n, value: "x" }).ok).toBe(false);
    expect(ok({ name: "a", value: "x" }, ["a"]).ok).toBe(false);
  });

  it("checks the value against the type, and only accepts the global scope", () => {
    expect(ok({ name: "n", type: "number", value: "abc" }).ok).toBe(false);
    expect(ok({ name: "n", type: "number", value: 4 }).ok).toBe(true);
    expect(ok({ name: "e", type: "enum", enumValues: ["a", "b"], value: "c" }).ok).toBe(false);
    expect(ok({ name: "e", type: "enum", enumValues: ["a", "b"], value: "a" }).ok).toBe(true);
    expect(ok({ name: "s", value: "x", scope: "workspace" }).ok).toBe(false);
    expect(ok({ name: "s", type: "number", value: "1", secret: true }).ok).toBe(false);
  });
});

describe("/api/variables", () => {
  it("creates, lists, edits and deletes a plain variable", async () => {
    const created = (await (await call("POST", "/api/variables", { name: "company", value: "Acme", description: "who" })).json()) as { id: number };
    const list = (await (await call("GET", "/api/variables")).json()) as Array<Record<string, unknown>>;
    expect(list[0]).toMatchObject({ name: "company", value: "Acme", secret: false, scope: "global", usage: { agents: 0, prompts: 0 } });
    expect((await call("PATCH", `/api/variables/${created.id}`, { value: "Beta" })).status).toBe(200);
    expect(getVariableByName(db, "company")?.value).toBe("Beta");
    expect((await call("POST", "/api/variables", { name: "company", value: "x" })).status).toBe(400);
    expect((await call("DELETE", `/api/variables/${created.id}`)).status).toBe(200);
    expect((await call("DELETE", `/api/variables/${created.id}`)).status).toBe(404);
  });

  it("a secret is write-only: never returned, never in the table, sealed on disk", async () => {
    const res = await call("POST", "/api/variables", { name: "GH", value: SECRET, secret: true });
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text).variable).toMatchObject({ name: "GH", secret: true, set: true });
    const list = await (await call("GET", "/api/variables")).text();
    expect(list).not.toContain(SECRET);
    expect(JSON.parse(list)[0]).toMatchObject({ secret: true, set: true });
    expect(JSON.parse(list)[0]).not.toHaveProperty("value");
    // not in the database at all
    const dump = JSON.stringify(db.prepare("SELECT * FROM cortex_variables").all());
    expect(dump).not.toContain(SECRET);
    // not in plaintext in any file of the key store
    for (const f of readdirSync(dir)) {
      if (f === "secret.key") continue;
      expect(readFileSync(join(dir, f), "utf8")).not.toContain(SECRET);
    }
    // a PATCH without a value keeps it; the secret flag cannot be flipped
    const id = JSON.parse(text).id as number;
    expect((await call("PATCH", `/api/variables/${id}`, { description: "token" })).status).toBe(200);
    expect(revealSecrets("{{secret.GH}}").value).toBe(SECRET);
    expect((await call("PATCH", `/api/variables/${id}`, { secret: false })).status).toBe(400);
    // deleting removes the sealed value
    await call("DELETE", `/api/variables/${id}`);
    expect(revealSecrets("{{secret.GH}}").unresolved).toEqual(["secret.GH"]);
  });

  it("renaming a secret moves its sealed value", async () => {
    const id = JSON.parse(await (await call("POST", "/api/variables", { name: "OLD", value: SECRET, secret: true })).text()).id as number;
    await call("PATCH", `/api/variables/${id}`, { name: "NEW" });
    expect(revealSecrets("{{secret.NEW}} {{secret.OLD}}").value).toBe(`${SECRET} {{secret.OLD}}`);
  });

  it("/api/template/resolve uses global then built-in scopes and never resolves a secret", async () => {
    await call("POST", "/api/variables", { name: "company", value: "Acme" });
    await call("POST", "/api/variables", { name: "GH", value: SECRET, secret: true });
    const res = await call("POST", "/api/template/resolve", { payload: { p: "{{company}} {{timezone}} {{secret.GH}}" }, agentName: "Bot" });
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    const j = JSON.parse(text) as { resolved: { p: string }; unresolved: string[]; resolvedFrom: Record<string, string> };
    expect(j.resolved.p).toMatch(/^Acme \S+ \{\{secret\.GH\}\}$/);
    expect(j.unresolved).toEqual(["secret.GH"]);
    expect(j.resolvedFrom).toMatchObject({ company: "global", timezone: "builtin" });
  });

  it("usage counts agents and prompts that reference a token", async () => {
    await call("POST", "/api/variables", { name: "company", value: "Acme" });
    await call("POST", "/api/variables", { name: "GH", value: SECRET, secret: true });
    db.prepare("INSERT INTO cortex_agents (agent_id, name, config) VALUES ('a1','A',?)").run(JSON.stringify({ prompt: "Hi {{company}}", env: "{{secret.GH}}" }));
    insertPrompt(db, { name: "p", body: "{{company}} and {{company}}", type: "snippet", tags: [], attachments: { toolNames: [], mcpServerIds: [] } } as never);
    const list = (await (await call("GET", "/api/variables")).json()) as Array<{ name: string; usage: { agents: number; prompts: number } }>;
    expect(list.find((v) => v.name === "company")?.usage).toEqual({ agents: 1, prompts: 1 });
    expect(list.find((v) => v.name === "GH")?.usage).toEqual({ agents: 1, prompts: 0 });
    expect(variableUsage(db).get("company")).toEqual({ agents: 1, prompts: 1 });
  });
});

describe("launch paths resolve globals; secrets never persist resolved", () => {
  it("resolveLaunchPayload with the runtime scopes fills a global and keeps {{secret.X}} in the snapshot", async () => {
    await call("POST", "/api/variables", { name: "company", value: "Acme" });
    await call("POST", "/api/variables", { name: "GH", value: SECRET, secret: true });
    const r = resolveLaunchPayload({ prompt: "Hi {{company}} on {{date}}", systemPrompt: "{{secret.GH}}", variables: [], variableValues: {} }, runtimeScopes({ now: NOW, timezone: "UTC" }));
    const snapshot = JSON.stringify(r.value);
    expect(snapshot).toContain("Hi Acme on");
    expect(snapshot).not.toContain(SECRET);
    expect(snapshot).toContain("{{secret.GH}}");
    expect(r.unresolved).toEqual(["secret.GH"]);
  });
});

describe("where a secret may and may not appear", () => {
  const params = {
    provider: "test",
    mcpConfigs: [{ name: "gh", transport: "stdio" as const, command: "npx", args: ["srv", "--token={{secret.GH}}"], env: { GITHUB_TOKEN: "{{secret.GH}}" } }],
  };

  beforeEach(async () => {
    await call("POST", "/api/variables", { name: "GH", value: SECRET, secret: true });
  });

  it("the reveal step substitutes it into the MCP config, in memory", () => {
    const [server] = revealMcpSecrets(params.mcpConfigs) ?? [];
    expect(server?.env?.GITHUB_TOKEN).toBe(SECRET);
    expect(server?.args?.[1]).toBe(`--token=${SECRET}`);
  });

  it("an unknown secret stays a literal placeholder", () => {
    const [server] = revealMcpSecrets([{ ...params.mcpConfigs[0]!, env: { T: "{{secret.NOPE}}" } }]) ?? [];
    expect(server?.env?.T).toBe("{{secret.NOPE}}");
  });

  it("the build funnel reveals it, and the framework's toConfig() redacts it again", async () => {
    // The builder holds the revealed value in memory; since the framework's secret audit its `toConfig()`
    // shows `[redacted:NAME]` for secret slots, so the value never reaches a config dump or an export.
    const cfg = (await cortexAgentBuilder(params)).toConfig();
    const json = JSON.stringify(cfg);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain("{{secret.GH}}");
    expect(cfg.mcpServers?.[0]?.env?.GITHUB_TOKEN).toBe("[redacted:GITHUB_TOKEN]");
  });

  it("an agent export keeps the placeholder, never the value, and notes the secret", () => {
    const { source, notInCode } = cortexAgentSource(params, "agent");
    expect(source).not.toContain(SECRET);
    expect(JSON.stringify(notInCode)).not.toContain(SECRET);
    expect(notInCode.some((n) => n.setting.includes("secret.GH") && n.detail?.includes("Needs a value on the target"))).toBe(true);
  });

  it("a plain global referenced by an export is listed by name", async () => {
    await call("POST", "/api/variables", { name: "company", value: "Acme" });
    const { notInCode } = cortexAgentSource({ provider: "test", systemPrompt: "You work for {{company}}" }, "agent");
    expect(notInCode.some((n) => n.setting === "Global variable {{company}}")).toBe(true);
  });

  it("the prompt export notes beside the file (file format unchanged)", async () => {
    await call("POST", "/api/variables", { name: "company", value: "Acme" });
    insertPrompt(db, { name: "p", body: "{{company}} {{secret.GH}} {{other}}", type: "snippet", tags: [], attachments: { toolNames: [], mcpServerIds: [] } } as never);
    const res = await new Elysia().use(promptTransferRouter(db)).handle(
      new Request("http://localhost/export/variables", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
    );
    const { notes } = (await res.json()) as { notes: Array<{ name: string; secret: boolean; note: string }> };
    expect(notes.map((n) => [n.name, n.secret])).toEqual([["company", false], ["GH", true]]);
    expect(JSON.stringify(notes)).not.toContain(SECRET);
    expect(notes[1]?.note).toContain("Needs a value on the target");
  });

  it("ingest scrubs a revealed secret from stored events and the live stream", async () => {
    revealSecrets("{{secret.GH}}");
    const bridge = Effect.runSync(CortexEventBridge.pipe(Effect.provide(CortexEventBridgeLive)));
    const layer = CortexIngestServiceLive(db).pipe(Layer.provide(Layer.succeed(CortexEventBridge, bridge)));
    const ingest = await Effect.runPromise(CortexIngestService.pipe(Effect.provide(layer)));
    const event = { _tag: "ToolCallCompleted", agentId: "ag", taskId: "run-1", toolName: "mcp", result: `error: bad token ${SECRET}` } as never;
    await Effect.runPromise(ingest.handleEvent("ag", "run-1", { v: 1, agentId: "ag", runId: "run-1", event }));
    const stored = JSON.stringify(db.prepare("SELECT payload FROM cortex_events").all());
    expect(stored).not.toContain(SECRET);
    expect(stored).toContain(SCRUBBED);
  });

  it("scrubSecrets is a no-op with nothing registered and keeps non-plain objects intact", () => {
    const d = new Date();
    const v = { s: "x", d };
    expect(scrubSecrets(v)).toBe(v);
    revealSecrets("{{secret.GH}}");
    const out = scrubSecrets({ s: `a ${SECRET} b`, d, n: [SECRET] });
    expect(out.s).toBe(`a ${SCRUBBED} b`);
    expect(out.d).toBe(d);
    expect(out.n).toEqual([SCRUBBED]);
  });
});

describe("variableRefsOf / describeVariableUse", () => {
  it("splits plain and secret references from any payload", () => {
    expect(variableRefsOf({ a: "{{x}} {{ y }}", b: ["{{secret.K}}", "{{x}}"] })).toEqual({ plain: ["x", "y"], secret: ["K"] });
    expect(variableRefsOf("no tokens")).toEqual({ plain: [], secret: [] });
  });

  it("says which layer satisfies each reference", () => {
    const globals = [{ name: "company", type: "enum", secret: false }, { name: "GH", type: "string", secret: true }];
    const uses = describeVariableUse({ plain: ["tone", "company", "date", "ghost", "GH"], secret: ["GH", "MISSING"] }, globals, ["tone"]);
    expect(uses).toEqual([
      { name: "tone", satisfiedBy: "agent" },
      { name: "company", satisfiedBy: "global", type: "enum" },
      { name: "date", satisfiedBy: "builtin", type: "string" },
      { name: "ghost", satisfiedBy: "missing" },
      { name: "GH", satisfiedBy: "missing" },
      { name: "GH", satisfiedBy: "global", type: "string", secret: true },
      { name: "MISSING", satisfiedBy: "missing", secret: true },
    ]);
  });

  it("promptVariableNotes lists plain globals by name and secrets as needing a value", () => {
    const notes = promptVariableNotes([{ id: 1, name: "", body: "{{c}} {{secret.S}} {{d}}" }], [{ name: "c", type: "string", secret: false }, { name: "S", type: "string", secret: true }]);
    expect(notes.map((n) => [n.source, n.name, n.secret])).toEqual([["#1", "c", false], ["#1", "S", true]]);
  });

  it("globalsSnapshot carries no values", async () => {
    await call("POST", "/api/variables", { name: "GH", value: SECRET, secret: true });
    expect(JSON.stringify(globalsSnapshot())).not.toContain(SECRET);
  });
});
