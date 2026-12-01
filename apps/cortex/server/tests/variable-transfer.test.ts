// Run: bun run repo test apps/cortex/server/tests/variable-transfer.test.ts
//
// Variables in import/export: the `cortex-variables` file, opt-in bundling in prompt and agent exports,
// the ONE plan (planVariableImport) every import reuses, all-or-nothing apply, and where a secret value
// may and may not appear (it may nowhere: every export path is scanned for a planted secret).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "../db/schema.js";
import { insertPrompt, listPrompts } from "../db/prompt-queries.js";
import { getVariableByName, listVariables } from "../db/variable-queries.js";
import { variablesRouter } from "../api/variables.js";
import { promptTransferRouter } from "../api/prompts-transfer.js";
import { agentConfigSourceRouter } from "../api/agent-config-source.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { createVariable, useVariableDatabase } from "../services/global-variables.js";
import { installProviderKeyStore, ProviderKeyStore } from "../services/provider-key-store.js";
import { clearRevealedSecrets } from "../services/secret-scrub.js";
import { rewriteTokens } from "../services/resolve-template.js";
import { variableRefsOf } from "../services/variable-usage.js";
import { cortexAgentSource } from "../services/cortex-agent-source.js";
import {
  MAX_VARIABLES,
  applyVariablesPlan,
  bundleReferenced,
  parseVariablesFile,
  planVariableImport,
  variablesToFile,
  type VariableBundle,
} from "../services/variable-transfer.js";
import { applyPromptImport, planPromptImport } from "../services/prompt-import.js";

const SECRET = "ghp_SuperSecretValue_0123456789";
/** U+2028 ends a line comment in JavaScript. */
const LINE_SEPARATOR = String.fromCharCode(0x2028);

let db: Database;
let dir: string;
beforeEach(() => {
  db = new Database(":memory:");
  applySchema(db);
  dir = mkdtempSync(join(tmpdir(), "cortex-vtransfer-"));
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

const mk = (input: Parameters<typeof createVariable>[1], into: Database = db) => {
  const r = createVariable(into, input);
  if (!r.ok) throw new Error(r.error);
};
const rows = () => listVariables(db);
const noAttach = { tools: [], mcpServerIds: [] };
const json = (b: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

describe("the cortex-variables file", () => {
  it("round-trips plain variables losslessly (enum, multiline, description)", () => {
    mk({ name: "tone", type: "enum", enumValues: ["formal", "casual"], value: "casual", description: "voice" });
    mk({ name: "boiler", type: "multiline", value: "line one\nline two\n\ttabbed" });
    mk({ name: "limit", type: "number", value: "42" });
    const file = variablesToFile(rows(), { now: new Date("2026-12-01T00:00:00Z") });
    expect(file.format).toBe("cortex-variables");
    expect(file.version).toBe(1);
    expect(file.exportedAt).toBe("2026-12-01T00:00:00.000Z");
    const parsed = parseVariablesFile(JSON.stringify(file));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.problems).toEqual([]);
    const by = new Map(parsed.entries.map((e) => [e.name, e]));
    expect(by.get("tone")).toMatchObject({ type: "enum", value: "casual", enumValues: ["formal", "casual"], description: "voice", secret: false });
    expect(by.get("boiler")?.value).toBe("line one\nline two\n\ttabbed");
    expect(by.get("limit")).toMatchObject({ type: "number", value: "42" });
  });

  it("a secret travels as its name only: no value anywhere in the produced JSON", () => {
    mk({ name: "GH", value: SECRET, secret: true });
    mk({ name: "plain", value: "ok" });
    const text = JSON.stringify(variablesToFile(rows()));
    expect(text).not.toContain(SECRET);
    const gh = (JSON.parse(text) as { variables: Array<Record<string, unknown>> }).variables.find((v) => v.name === "GH");
    expect(gh).toEqual({ name: "GH", type: "string", description: "", enumValues: [], secret: true });
    // defense in depth: even a secret ROW that somehow held a value is written without it
    const leaky = rows().map((r) => (r.secret ? { ...r, value: "LEAKED_VALUE" } : r));
    expect(JSON.stringify(variablesToFile(leaky))).not.toContain("LEAKED_VALUE");
  });

  it("a hostile file's secret entry never carries a value into the plan", () => {
    const text = JSON.stringify({ format: "cortex-variables", version: 1, variables: [{ name: "GH", secret: true, value: "EVIL_VALUE", type: "string" }] });
    const parsed = parseVariablesFile(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(JSON.stringify(parsed.entries)).not.toContain("EVIL_VALUE");
    const plan = planVariableImport({ existing: [], bundle: { variables: parsed.entries, secretNames: [] } });
    expect(plan.items[0]).toMatchObject({ name: "GH", action: "needs-value", secret: true });
    expect(applyVariablesPlan(db, plan)).toMatchObject({ ok: true, created: 0 });
    expect(getVariableByName(db, "GH")).toBeNull();
  });

  it("refuses a wrong format, a newer version, bad json, an oversize file and too many variables", () => {
    const reason = (text: string) => {
      const p = parseVariablesFile(text);
      return p.ok ? "ok" : p.reason;
    };
    expect(reason("nope")).toBe("not-json");
    expect(reason(JSON.stringify({ format: "cortex-prompts", version: 1, variables: [] }))).toBe("not-a-variables-file");
    expect(reason(JSON.stringify({ format: "cortex-variables", version: 2, variables: [] }))).toBe("unsupported-version");
    expect(reason(JSON.stringify({ format: "cortex-variables", version: 1 }))).toBe("not-a-variables-file");
    expect(reason(JSON.stringify({ format: "cortex-variables", version: 1, variables: [] }))).toBe("no-variables");
    expect(reason("x".repeat(2_000_001))).toBe("too-large");
    const many = Array.from({ length: MAX_VARIABLES + 1 }, (_, i) => ({ name: `v${i}`, value: "x" }));
    expect(reason(JSON.stringify({ format: "cortex-variables", version: 1, variables: many }))).toBe("too-many-variables");
  });

  it("validates every entry through the one variable validator and lists the bad ones", () => {
    const text = JSON.stringify({
      format: "cortex-variables",
      version: 1,
      variables: [
        { name: "good", value: "x" },
        { name: "date", value: "x" }, // a built-in name
        { name: "1bad", value: "x" },
        { name: "n", type: "number", value: "abc" },
        { name: "tone", type: "enum", enumValues: ["a"], value: "zzz" },
        { name: "good", value: "dup" },
        "not an object",
        { name: "nov" },
      ],
    });
    const p = parseVariablesFile(text);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.entries.map((e) => e.name)).toEqual(["good"]);
    expect(p.problems.length).toBe(7);
    expect(p.problems.some((x) => x.message.includes("built-in"))).toBe(true);
    expect(p.problems.some((x) => x.message.includes("twice"))).toBe(true);
  });

  it("a hostile __proto__ key or name is plain data and pollutes nothing", () => {
    const text = '{"format":"cortex-variables","version":1,"__proto__":{"polluted":true},"variables":[{"__proto__":{"secret":true},"name":"__proto__","value":"x"},{"name":"b","value":"y","__proto__":{"value":"z"}}]}';
    const p = parseVariablesFile(text);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.entries.map((e) => [e.name, e.value, e.secret])).toEqual([["__proto__", "x", false], ["b", "y", false]]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // planned and applied through Maps: the name `__proto__` is just a name
    const plan = planVariableImport({ existing: [], bundle: { variables: p.entries, secretNames: [] }, choices: { byName: new Map([["__proto__", { action: "skip" }]]) } });
    expect(plan.items.map((i) => [i.name, i.action])).toEqual([["__proto__", "skip"], ["b", "create"]]);
  });

  it("strips control characters and ignores unknown fields", () => {
    const text = JSON.stringify({
      format: "cortex-variables",
      version: 1,
      extra: { a: 1 },
      variables: [{ name: "a", value: "he\u0000llo\u0007", description: "d\u0001", scope: "workspace", id: 9, unknown: true }],
    });
    const p = parseVariablesFile(text);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.entries[0]).toEqual({ name: "a", type: "string", value: "hello", description: "d", enumValues: [], secret: false });
  });
});

describe("bundleReferenced", () => {
  it("bundles only referenced plain globals; secrets are names", () => {
    mk({ name: "company", value: "Acme" });
    mk({ name: "unused", value: "u" });
    mk({ name: "GH", value: SECRET, secret: true });
    const refs = variableRefsOf("{{company}} {{secret.GH}} {{secret.OTHER}} {{date}} {{gone}}");
    const b = bundleReferenced(rows(), refs);
    expect(b.variables.map((v) => v.name)).toEqual(["company"]);
    expect(b.secretNames).toEqual(["GH", "OTHER"]);
    expect(JSON.stringify(b)).not.toContain(SECRET);
  });
});

describe("planVariableImport", () => {
  const entry = (name: string, value: string) => ({ name, type: "string" as const, value, description: "", enumValues: [], secret: false });
  const bundle = (...vs: ReturnType<typeof entry>[]): VariableBundle => ({ variables: vs, secretNames: [] });
  const ex = (name: string, value: string, secret = false) => ({ name, type: "string", value: secret ? null : value, secret });

  it("creates a missing global with the bundled default and reports the rest of the layers", () => {
    const refs = variableRefsOf("{{company}} {{tone}} {{date}} {{own}} {{nowhere}} {{secret.GH}}");
    const plan = planVariableImport({
      existing: [ex("tone", "formal"), ex("GH", "", true)],
      bundle: { variables: [entry("company", "Acme")], secretNames: ["GH"] },
      refs,
      agentVariableNames: ["own"],
    });
    const use = Object.fromEntries(plan.uses.map((u) => [u.name, u.satisfiedBy]));
    expect(use).toEqual({ company: "missing", tone: "global", date: "builtin", own: "agent", nowhere: "missing", GH: "global" });
    const act = Object.fromEntries(plan.items.map((i) => [i.name, i.action]));
    expect(act.company).toBe("create");
    expect(act.nowhere).toBe("missing");
    expect(act.GH).toBe("same");
    expect(act.tone).toBeUndefined();
  });

  it("a secret the target lacks is needs-value, never created", () => {
    const plan = planVariableImport({ existing: [], bundle: { variables: [], secretNames: ["GH"] }, refs: variableRefsOf("{{secret.GH}}") });
    expect(plan.items.find((i) => i.name === "GH")).toMatchObject({ action: "needs-value", secret: true });
    expect(plan.counts["needs-value"]).toBe(1);
  });

  it("same name, same value: nothing to do; different value: keep by default", () => {
    const plan = planVariableImport({ existing: [ex("a", "1"), ex("b", "1")], bundle: bundle(entry("a", "1"), entry("b", "2")) });
    expect(plan.items.map((i) => [i.name, i.action])).toEqual([["a", "same"], ["b", "keep"]]);
    expect(plan.items[1]).toMatchObject({ existingValue: "1", value: "2", collides: true });
  });

  it("overwrite replaces the value; rename saves under a free name and records the rewrite; skip leaves it", () => {
    const base = { existing: [ex("b", "1"), ex("b_2", "x")], bundle: bundle(entry("b", "2")) };
    const ow = planVariableImport({ ...base, choices: { collision: "overwrite" } });
    expect(ow.items[0]).toMatchObject({ action: "overwrite", finalName: "b" });
    const rn = planVariableImport({ ...base, choices: { collision: "rename" } });
    expect(rn.items[0]).toMatchObject({ action: "rename", finalName: "b_3" });
    expect(rn.renames).toEqual([{ from: "b", to: "b_3" }]);
    const sk = planVariableImport({ ...base, choices: { byName: new Map([["b", { action: "skip" }]]) } });
    expect(sk.items[0]?.action).toBe("skip");
  });

  it("a per-variable choice beats the default collision choice", () => {
    const plan = planVariableImport({
      existing: [ex("a", "1"), ex("b", "1")],
      bundle: bundle(entry("a", "2"), entry("b", "2")),
      choices: { collision: "overwrite", byName: new Map([["b", { action: "keep" }]]) },
    });
    expect(plan.items.map((i) => i.action)).toEqual(["overwrite", "keep"]);
  });

  it("map points a missing variable at an existing global and records the rewrite", () => {
    const plan = planVariableImport({
      existing: [ex("org", "Acme")],
      bundle: bundle(entry("company", "Other")),
      refs: variableRefsOf("{{company}} {{ghost}}"),
      choices: { byName: new Map([["company", { action: "map", to: "org" }], ["ghost", { action: "map", to: "org" }]]) },
    });
    expect(plan.items.map((i) => [i.name, i.action])).toEqual([["company", "map"], ["ghost", "map"]]);
    expect(plan.renames).toEqual([{ from: "company", to: "org" }, { from: "ghost", to: "org" }]);
    expect(applyVariablesPlan(db, plan)).toMatchObject({ ok: true, created: 0 });
  });

  it("a map to a variable that does not exist falls back (never rewrites to nothing)", () => {
    const plan = planVariableImport({
      existing: [],
      bundle: bundle(entry("company", "Other")),
      choices: { byName: new Map([["company", { action: "map", to: "nope" }]]) },
    });
    expect(plan.items[0]?.action).toBe("create");
    expect(plan.renames).toEqual([]);
    expect(plan.notes.join(" ")).toContain("nope");
  });

  it("an incoming plain variable whose name is a local secret is renamed, never overwritten", () => {
    const plan = planVariableImport({ existing: [ex("GH", "", true)], bundle: bundle(entry("GH", "plain")), choices: { collision: "overwrite" } });
    expect(plan.items[0]).toMatchObject({ action: "rename", finalName: "GH_2" });
  });

  it("the same plan type serves every caller: counts add up", () => {
    const plan = planVariableImport({ existing: [ex("a", "1")], bundle: bundle(entry("a", "1"), entry("c", "3")) });
    expect(plan.counts).toMatchObject({ same: 1, create: 1 });
  });
});

describe("applyVariablesPlan", () => {
  it("creates, overwrites and renames in one transaction", () => {
    mk({ name: "b", value: "1" });
    mk({ name: "c", value: "1" });
    const bundle: VariableBundle = {
      variables: ["a", "b", "c"].map((n) => ({ name: n, type: "string" as const, value: "NEW", description: "", enumValues: [], secret: false })),
      secretNames: [],
    };
    const plan = planVariableImport({
      existing: rows(),
      bundle,
      choices: { collision: "overwrite", byName: new Map([["c", { action: "rename" }]]) },
    });
    expect(applyVariablesPlan(db, plan)).toMatchObject({ ok: true, created: 2, overwritten: 1 });
    expect(rows().map((r) => [r.name, r.value])).toEqual([["a", "NEW"], ["b", "NEW"], ["c", "1"], ["c_2", "NEW"]]);
  });

  it("a plan that no longer fits (a name taken meanwhile) changes nothing", () => {
    const bundle: VariableBundle = { variables: [{ name: "a", type: "string", value: "1", description: "", enumValues: [], secret: false }], secretNames: [] };
    const plan = planVariableImport({ existing: [], bundle });
    mk({ name: "a", value: "taken" });
    const out = applyVariablesPlan(db, plan);
    expect(out.ok).toBe(false);
    expect(rows().map((r) => r.value)).toEqual(["taken"]);
  });
});

describe("rewriteTokens", () => {
  it("renames plain tokens in every string leaf and leaves secret and unlisted tokens alone", () => {
    const out = rewriteTokens({ a: "x {{ company }} {{secret.company}} {{other}}", b: ["{{company}}", 3] }, new Map([["company", "org"]]));
    expect(out).toEqual({ a: "x {{org}} {{secret.company}} {{other}}", b: ["{{org}}", 3] });
  });
});

describe("prompt export and import with variables", () => {
  const app = () => new Elysia().use(promptTransferRouter(db));
  const seed = () => {
    mk({ name: "company", value: "Acme" });
    mk({ name: "GH", value: SECRET, secret: true });
    insertPrompt(db, { name: "p1", body: "Hi {{company}} {{secret.GH}} {{date}}", type: "system", tags: [], attachments: noAttach });
  };

  it("export without the opt-in has no variables block (format unchanged)", async () => {
    seed();
    const file = (await (await app().handle(new Request("http://localhost/export", json({})))).json()) as Record<string, unknown>;
    expect("variables" in file).toBe(false);
    expect(file.version).toBe(1);
  });

  it("export with includeVariables bundles the referenced plain globals and the secret NAME only", async () => {
    seed();
    const text = await (await app().handle(new Request("http://localhost/export", json({ includeVariables: true })))).text();
    expect(text).not.toContain(SECRET);
    const file = JSON.parse(text) as { version: number; variables: VariableBundle & { format: string } };
    expect(file.version).toBe(1);
    expect(file.variables.variables.map((v) => [v.name, v.value])).toEqual([["company", "Acme"]]);
    expect(file.variables.secretNames).toEqual(["GH"]);
  });

  it("import preview on an empty target plans the bundled variables; apply creates them with the prompts", async () => {
    seed();
    const text = await (await app().handle(new Request("http://localhost/export", json({ includeVariables: true })))).text();
    const target = new Database(":memory:");
    applySchema(target);
    const tapp = new Elysia().use(promptTransferRouter(target));
    const preview = (await (await tapp.handle(new Request("http://localhost/import/preview", json({ text })))).json()) as {
      variables: { items: Array<{ name: string; action: string }>; uses: Array<{ name: string; satisfiedBy: string }> };
    };
    expect(preview.variables.items.map((i) => [i.name, i.action])).toEqual([["company", "create"], ["GH", "needs-value"]]);
    expect(listVariables(target)).toEqual([]); // preview changes nothing
    const applied = (await (await tapp.handle(new Request("http://localhost/import", json({ text })))).json()) as { outcome: { created: number; variables: { created: number } } };
    expect(applied.outcome.created).toBe(1);
    expect(applied.outcome.variables.created).toBe(1);
    expect(listVariables(target).map((r) => [r.name, r.value, r.secret])).toEqual([["company", "Acme", false]]);
    expect(JSON.stringify(target.prepare("SELECT * FROM cortex_variables").all())).not.toContain(SECRET);
  });

  it("a rename choice rewrites the imported prompt's token to the new name", async () => {
    seed();
    const text = await (await app().handle(new Request("http://localhost/export", json({ includeVariables: true })))).text();
    // The target already has a different `company`.
    const target = new Database(":memory:");
    applySchema(target);
    useVariableDatabase(target);
    mk({ name: "company", value: "Other" }, target);
    const tapp = new Elysia().use(promptTransferRouter(target));
    await tapp.handle(new Request("http://localhost/import", json({ text, variables: { collision: "rename" } })));
    expect(listVariables(target).map((r) => [r.name, r.value])).toEqual([["company", "Other"], ["company_2", "Acme"]]);
    expect(listPrompts(target)[0]?.body).toContain("{{company_2}}");
    useVariableDatabase(db);
  });

  it("an old prompt file with no block still imports, and reports missing referenced variables", async () => {
    const text = JSON.stringify({ format: "cortex-prompts", version: 1, exportedAt: "x", prompts: [{ name: "p", body: "{{gone}} {{secret.S}}", type: "snippet" }] });
    const res = await app().handle(new Request("http://localhost/import/preview", json({ text })));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { variables: { uses: Array<{ name: string; satisfiedBy: string }>; items: Array<{ name: string; action: string }> } };
    expect(body.variables.uses.map((u) => [u.name, u.satisfiedBy])).toEqual([["gone", "missing"], ["S", "missing"]]);
    expect(body.variables.items.map((i) => i.action)).toEqual(["missing", "needs-value"]);
  });

  it("a prompt file with nothing referenced has no variables plan at all", async () => {
    const text = JSON.stringify({ format: "cortex-prompts", version: 1, exportedAt: "x", prompts: [{ name: "p", body: "hello", type: "snippet" }] });
    const body = (await (await app().handle(new Request("http://localhost/import/preview", json({ text })))).json()) as Record<string, unknown>;
    expect("variables" in body).toBe(false);
  });

  it("variables and prompts are all-or-nothing: a prompt that fails rolls the created variables back", () => {
    const bundle: VariableBundle = { variables: [{ name: "v1", type: "string", value: "1", description: "", enumValues: [], secret: false }], secretNames: [] };
    const vplan = planVariableImport({ existing: [], bundle });
    const pplan = planPromptImport([], [{ name: "p", body: "b", type: "snippet", tags: [], attachments: noAttach }], "skip", { tools: new Set(), mcpServers: [] });
    // Poison the prompt insert: a CHECK-violating type slips past planning, SQLite refuses it at apply.
    const poisoned = { ...pplan, items: pplan.items.map((i) => ({ ...i, type: "bogus" as never })) };
    db.exec("CREATE TRIGGER block_prompt BEFORE INSERT ON cortex_prompts BEGIN SELECT RAISE(ABORT, 'no prompts today'); END");
    const out = applyPromptImport(db, poisoned, vplan);
    expect(out.ok).toBe(false);
    expect(rows()).toEqual([]);
  });
});

describe("agent export and import with variables", () => {
  const agentApp = () => new Elysia().use(agentConfigSourceRouter(CortexStoreServiceLive(db), { variablesDb: db }));
  const body = (extra: Record<string, unknown> = {}) => ({
    prompt: "go",
    agentName: "bot",
    provider: "test",
    systemPrompt: "You work for {{company}} using {{secret.GH}} on {{date}}",
    ...extra,
  });
  const post = async (path: string, b: unknown) => {
    const res = await agentApp().handle(new Request(`http://localhost/api/agent-config${path}`, json(b)));
    return { status: res.status, text: await res.text() };
  };

  it("file export is byte-for-byte the old shape without the opt-in", async () => {
    mk({ name: "company", value: "Acme" });
    const r = await post("/file", body());
    const doc = JSON.parse(r.text) as { document: { metadata: Record<string, unknown> }; notInFile: Array<{ setting: string }> };
    expect("cortex-variables" in doc.document.metadata).toBe(false);
    expect(doc.notInFile.some((n) => n.setting.includes("company"))).toBe(true);
  });

  it("referencedGlobals counts tokens in the agent's text fields, not names listed in `variables`", async () => {
    mk({ name: "company", value: "Acme" });
    mk({ name: "region", value: "EU" });
    mk({ name: "GH", value: SECRET, secret: true });
    // `company` is only in the prompt, `region` only in a skill-ish text field; `variables` lists neither.
    const b = body({ taskContext: { note: "serve {{region}}" }, variables: [] });
    for (const path of ["/file", "/source"]) {
      const r = JSON.parse((await post(path, b)).text) as { referencedGlobals: { plain: number; secret: number } };
      expect(r.referencedGlobals).toEqual({ plain: 2, secret: 1 });
    }
    // listing the token in `variables` as well does not count it twice
    const listed = body({ variables: [{ name: "company", type: "string", required: true }] });
    const r2 = JSON.parse((await post("/file", listed)).text) as { referencedGlobals: { plain: number; secret: number } };
    expect(r2.referencedGlobals).toEqual({ plain: 1, secret: 1 });
  });

  it("file export with includeVariables bundles in metadata; secret as a name; no value anywhere", async () => {
    mk({ name: "company", value: "Acme" });
    mk({ name: "GH", value: SECRET, secret: true });
    const r = await post("/file", body({ includeVariables: true }));
    expect(r.text).not.toContain(SECRET);
    const doc = JSON.parse(r.text) as { document: { metadata: Record<string, VariableBundle & { format: string; version: number }> }; notInFile: Array<{ setting: string }> };
    const block = doc.document.metadata["cortex-variables"]!;
    expect(block.format).toBe("cortex-variables");
    expect(block.variables.map((v) => [v.name, v.value])).toEqual([["company", "Acme"]]);
    expect(block.secretNames).toEqual(["GH"]);
    // the bundled plain global is no longer a "not in file" note; the secret still is
    expect(doc.notInFile.some((n) => n.setting === "Global variable {{company}}")).toBe(false);
    expect(doc.notInFile.some((n) => n.setting.includes("secret.GH"))).toBe(true);
  });

  it("TypeScript export keeps placeholders and notes the globals unless includeVariables adds a commented block", async () => {
    mk({ name: "company", value: `Acme${LINE_SEPARATOR}EVIL();\nmore` });
    mk({ name: "GH", value: SECRET, secret: true });
    const off = JSON.parse((await post("/source", body())).text) as { source: string; notInCode: Array<{ setting: string }> };
    expect(off.source).not.toContain("Cortex variables");
    expect(off.notInCode.some((n) => n.setting === "Global variable {{company}}")).toBe(true);
    const onRes = await post("/source", body({ includeVariables: true }));
    expect(onRes.text).not.toContain(SECRET);
    const on = JSON.parse(onRes.text) as { source: string; notInCode: Array<{ setting: string }> };
    expect(on.source).toContain("// Cortex variables");
    expect(on.source).toContain('// company = "Acme');
    expect(on.source).toContain("// GH: secret, needs a value on the target");
    // no executable line can come out of a value: a line separator or newline stays inside the comment
    for (const line of on.source.split(/\r?\n/)) if (line.includes("EVIL")) expect(line.trimStart().startsWith("//")).toBe(true);
    expect(on.source).not.toContain(LINE_SEPARATOR);
    expect(on.notInCode.some((n) => n.setting === "Global variable {{company}}")).toBe(false);
  });

  it("cortexAgentSource without rows is unchanged", () => {
    mk({ name: "company", value: "Acme" });
    const a = cortexAgentSource({ provider: "test", systemPrompt: "{{company}}" }, "agent");
    expect(a.source).not.toContain("Cortex variables");
  });

  it("import of a bundled file plans create/needs-value and apply writes the globals and rewrites tokens", async () => {
    mk({ name: "company", value: "Acme" });
    mk({ name: "GH", value: SECRET, secret: true });
    const file = (await post("/file", body({ includeVariables: true }))).text;
    const document = JSON.stringify((JSON.parse(file) as { document: unknown }).document);
    const target = new Database(":memory:");
    applySchema(target);
    useVariableDatabase(target);
    const tapp = new Elysia().use(agentConfigSourceRouter(CortexStoreServiceLive(target), { variablesDb: target }));
    const call = async (b: unknown) => (await (await tapp.handle(new Request("http://localhost/api/agent-config/import", json(b)))).json()) as Record<string, any>;
    const preview = await call({ text: document });
    expect(preview.variablesPlan.items.map((i: { name: string; action: string }) => [i.name, i.action])).toEqual([["company", "create"], ["GH", "needs-value"]]);
    expect(preview.variablesPlan.uses.find((u: { name: string }) => u.name === "date").satisfiedBy).toBe("builtin");
    expect(listVariables(target)).toEqual([]);
    const applied = await call({ text: document, applyVariables: true });
    expect(applied.variablesOutcome).toMatchObject({ ok: true, created: 1 });
    expect(listVariables(target).map((r) => [r.name, r.secret])).toEqual([["company", false]]);
    expect(JSON.stringify(target.prepare("SELECT * FROM cortex_variables").all())).not.toContain(SECRET);
    // collision with a different value + rename: the fields' tokens follow the new name
    const target2 = new Database(":memory:");
    applySchema(target2);
    useVariableDatabase(target2);
    mk({ name: "company", value: "Different" }, target2);
    const t2 = new Elysia().use(agentConfigSourceRouter(CortexStoreServiceLive(target2), { variablesDb: target2 }));
    const r2 = (await (await t2.handle(new Request("http://localhost/api/agent-config/import", json({ text: document, applyVariables: true, variables: { collision: "rename" } })))).json()) as { fields: { systemPrompt?: string } };
    expect(r2.fields.systemPrompt).toContain("{{company_2}}");
    expect(getVariableByName(target2, "company_2")?.value).toBe("Acme");
    useVariableDatabase(db);
  });

  it("an old agent file with no block imports, flagging the missing referenced variables", async () => {
    const file = (await post("/file", body())).text;
    const document = JSON.stringify((JSON.parse(file) as { document: unknown }).document);
    const res = await agentApp().handle(new Request("http://localhost/api/agent-config/import", json({ text: document })));
    expect(res.status).toBe(200);
    const out = (await res.json()) as { variablesPlan: { uses: Array<{ name: string; satisfiedBy: string }> } };
    expect(out.variablesPlan.uses.map((u) => [u.name, u.satisfiedBy])).toEqual([["company", "missing"], ["date", "builtin"], ["GH", "missing"]]);
  });
});

describe("the variables routes", () => {
  const app = () => new Elysia().use(variablesRouter(db));

  it("GET /export writes every variable; secrets by name only", async () => {
    mk({ name: "a", value: "1" });
    mk({ name: "GH", value: SECRET, secret: true });
    const res = await app().handle(new Request("http://localhost/api/variables/export"));
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect((JSON.parse(text) as { format: string }).format).toBe("cortex-variables");
  });

  it("import preview changes nothing; import applies the plan; a bad file is 422 with a reason", async () => {
    const file = JSON.stringify({ format: "cortex-variables", version: 1, variables: [{ name: "a", value: "1" }, { name: "GH", secret: true }] });
    const pv = (await (await app().handle(new Request("http://localhost/api/variables/import/preview", json({ text: file })))).json()) as { plan: { items: Array<{ name: string; action: string }> } };
    expect(pv.plan.items.map((i) => [i.name, i.action])).toEqual([["a", "create"], ["GH", "needs-value"]]);
    expect(rows()).toEqual([]);
    const ap = (await (await app().handle(new Request("http://localhost/api/variables/import", json({ text: file })))).json()) as { outcome: { created: number } };
    expect(ap.outcome.created).toBe(1);
    expect(rows().map((r) => r.name)).toEqual(["a"]);
    const bad = await app().handle(new Request("http://localhost/api/variables/import", json({ text: "nope" })));
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { reason: string }).reason).toBe("not-json");
  });

  it("export then import on another database reproduces the plain variables", async () => {
    mk({ name: "tone", type: "enum", enumValues: ["a", "b"], value: "b" });
    const text = await (await app().handle(new Request("http://localhost/api/variables/export"))).text();
    const target = new Database(":memory:");
    applySchema(target);
    await new Elysia().use(variablesRouter(target)).handle(new Request("http://localhost/api/variables/import", json({ text })));
    expect(listVariables(target)[0]).toMatchObject({ name: "tone", type: "enum", value: "b", enumValues: ["a", "b"] });
  });
});

describe("secret value never enters any export path", () => {
  it("scans every produced artifact for a planted secret", async () => {
    mk({ name: "company", value: "Acme" });
    mk({ name: "GH", value: SECRET, secret: true });
    insertPrompt(db, { name: "p", body: "{{company}} {{secret.GH}}", type: "system", tags: [], attachments: noAttach });
    const prompts = new Elysia().use(promptTransferRouter(db));
    const agent = new Elysia().use(agentConfigSourceRouter(CortexStoreServiceLive(db), { variablesDb: db }));
    const vars = new Elysia().use(variablesRouter(db));
    const cfg = { prompt: "x", provider: "test", systemPrompt: "{{company}} {{secret.GH}}" };
    const artifacts = [
      await (await vars.handle(new Request("http://localhost/api/variables/export"))).text(),
      await (await vars.handle(new Request("http://localhost/api/variables"))).text(),
      await (await prompts.handle(new Request("http://localhost/export", json({})))).text(),
      await (await prompts.handle(new Request("http://localhost/export", json({ includeVariables: true })))).text(),
      await (await prompts.handle(new Request("http://localhost/export/variables", json({})))).text(),
      await (await agent.handle(new Request("http://localhost/api/agent-config/file", json(cfg)))).text(),
      await (await agent.handle(new Request("http://localhost/api/agent-config/file", json({ ...cfg, includeVariables: true })))).text(),
      await (await agent.handle(new Request("http://localhost/api/agent-config/source", json(cfg)))).text(),
      await (await agent.handle(new Request("http://localhost/api/agent-config/source", json({ ...cfg, includeVariables: true })))).text(),
    ];
    expect(artifacts.every((a) => a.length > 0)).toBe(true);
    for (const a of artifacts) expect(a).not.toContain(SECRET);
  });
});
