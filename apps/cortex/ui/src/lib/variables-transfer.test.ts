/** Variables in import/export, the UI side: plan parsing, decision options, wire body, calls. */
import { describe, expect, test } from "bun:test";
import { applyVariablesImport, exportVariablesFile, previewVariablesImport, variablesFileName } from "./variables-file.js";
import {
  actionLabel,
  choicesBody,
  decisionOptions,
  decisionOf,
  parseDecision,
  parsePlanView,
  planNeedsAttention,
  useLabel,
  withDecision,
  type PlannedVariableView,
  type VariablesPlanView,
} from "./variables-transfer.js";

const item = (over: Partial<PlannedVariableView>): PlannedVariableView => ({
  name: "company",
  action: "create",
  finalName: "company",
  type: "string",
  secret: false,
  bundled: true,
  value: "Acme",
  description: "",
  collides: false,
  ...over,
});
const plan = (items: PlannedVariableView[], extra: Partial<VariablesPlanView> = {}): VariablesPlanView => ({
  items,
  uses: [],
  counts: { create: 0, same: 0, keep: 0, overwrite: 0, rename: 0, skip: 0, map: 0, "needs-value": 0, missing: 0 },
  renames: [],
  notes: [],
  mapTargets: ["org"],
  ...extra,
});

describe("decisions", () => {
  test("a create can be created, skipped or mapped; a collision adds keep, replace and save-as", () => {
    expect(decisionOptions(item({}), ["org"]).map((o) => o.value)).toEqual(["create", "skip", "map:org"]);
    expect(decisionOptions(item({ action: "keep", collides: true, existingValue: "x" }), ["org"]).map((o) => o.value)).toEqual(["keep", "overwrite", "rename", "skip", "map:org"]);
  });

  test("a satisfied variable, a secret and a missing name have the right (few) options", () => {
    expect(decisionOptions(item({ action: "same" }), ["org"])).toEqual([]);
    expect(decisionOptions(item({ action: "needs-value", secret: true }), ["org"])).toEqual([]);
    expect(decisionOptions(item({ action: "missing", bundled: false }), ["org"]).map((o) => o.value)).toEqual(["missing", "map:org"]);
  });

  test("the current value reflects the plan's action", () => {
    expect(decisionOf(item({ action: "create" }))).toBe("create");
    expect(decisionOf(item({ action: "overwrite", collides: true }))).toBe("overwrite");
    expect(decisionOf(item({ action: "map", finalName: "org" }))).toBe("map:org");
    expect(decisionOf(item({ action: "missing" }))).toBe("missing");
  });

  test("parseDecision and withDecision build the wire choices; leaving it removes the entry", () => {
    expect(parseDecision("map:org")).toEqual({ action: "map", to: "org" });
    expect(parseDecision("overwrite")).toEqual({ action: "overwrite" });
    expect(parseDecision("missing")).toBeUndefined();
    const c1 = withDecision({ collision: "keep", byName: {} }, "a", "skip");
    const c2 = withDecision(c1, "b", "map:org");
    expect(choicesBody(c2)).toEqual({ collision: "keep", byName: { a: { action: "skip" }, b: { action: "map", to: "org" } } });
    expect(choicesBody(withDecision(c2, "a", "missing")).byName).toEqual({ b: { action: "map", to: "org" } });
    // a hostile name is just a key
    expect(Object.keys(choicesBody(withDecision({ collision: "keep", byName: {} }, "__proto__", "skip")).byName ?? {})).toEqual(["__proto__"]);
  });
});

describe("plan view", () => {
  test("parses the server's plan and refuses a malformed one", () => {
    const raw = { ...plan([item({})], { uses: [{ name: "date", satisfiedBy: "builtin", type: "string" }] }), extra: 1 };
    const p = parsePlanView(raw);
    expect(p?.items[0]?.name).toBe("company");
    expect(p?.uses[0]).toEqual({ name: "date", satisfiedBy: "builtin", type: "string" });
    expect(parsePlanView({ items: "x" })).toBeUndefined();
    expect(parsePlanView(null)).toBeUndefined();
    expect(parsePlanView({ items: [{ action: "bogus" }], uses: [], counts: {} })).toBeUndefined();
  });

  test("attention is needed for anything but already-satisfied variables", () => {
    expect(planNeedsAttention(plan([item({ action: "same" })]))).toBe(false);
    expect(planNeedsAttention(plan([item({ action: "same" }), item({ name: "b", action: "needs-value", secret: true })]))).toBe(true);
    expect(planNeedsAttention(plan([]))).toBe(false);
  });

  test("labels are plain words", () => {
    expect(actionLabel("needs-value")).toBe("Needs a value here");
    expect(useLabel("builtin")).toBe("built-in");
    expect(useLabel("agent")).toBe("set by the agent");
    expect(useLabel("missing")).toBe("not defined here");
  });
});

describe("calls", () => {
  const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

  test("export returns the file text; a failure returns the server's sentence", async () => {
    const ok = await exportVariablesFile(async () => new Response(JSON.stringify({ format: "cortex-variables", version: 1, variables: [] })));
    expect(ok.ok && JSON.parse(ok.value).format).toBe("cortex-variables");
    const bad = await exportVariablesFile(reply(500, { error: "nope" }));
    expect(bad).toEqual({ ok: false, error: "nope" });
  });

  test("preview and apply send the text and the choices", async () => {
    const seen: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      seen.push(`${url} ${String(init.body)}`);
      return new Response(JSON.stringify({ plan: plan([item({})]), problems: [], outcome: { ok: true, created: 1, overwritten: 0 } }));
    };
    const choices = withDecision({ collision: "rename", byName: {} }, "company", "skip");
    const pv = await previewVariablesImport("T", choices, fetchImpl);
    expect(pv.ok).toBe(true);
    const ap = await applyVariablesImport("T", choices, fetchImpl);
    expect(ap.ok && ap.value.created).toBe(1);
    expect(seen[0]).toContain("/api/variables/import/preview");
    expect(seen[0]).toContain('"collision":"rename"');
    expect(seen[1]).toContain("/api/variables/import ");
  });

  test("a refused file carries the reason", async () => {
    const r = await previewVariablesImport("x", { collision: "keep", byName: {} }, reply(422, { error: "not json", reason: "not-json" }));
    expect(r).toMatchObject({ ok: false, error: "not json", reason: "not-json" });
  });

  test("file name carries the date", () => {
    expect(variablesFileName(new Date("2026-12-01T10:00:00Z"))).toBe("cortex-variables-2026-12-01.json");
  });
});
