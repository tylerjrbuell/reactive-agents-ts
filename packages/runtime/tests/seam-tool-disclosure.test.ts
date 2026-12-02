/**
 * Seam pin: `.withTools({ disclosure, schemaBudget })` precedence +
 * `run-started.config.disclosure` (skills-and-extension-model spec 2026-11-06
 * §12.5 F2, §12.7 change 5; tool schema allocator spec 2026-12-01, "Public API
 * (DX)").
 *
 * Precedence, highest first: `.withTools({ disclosure })` > deprecated
 * `.withHarness` switches > `RA_*` env flags > `contextProfile.toolDisclosureMode`
 * > the tier default (`"auto"` on local and mid, `"discover"` on large and frontier). Mapping: auto→auto, all→full,
 * discover→discover, index→auto (deprecated alias, one notice per process).
 * Unset ⇒ the envelope's harness input is the caller's object unchanged.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool } from "@reactive-agents/tools";
import { buildRunEnvelopeFromConfig } from "../src/engine/run-envelope-config";
import { buildRunConfigSnapshot } from "../src/engine/execute-run-config";
import {
  disclosureHarness,
  INDEX_ALIAS_NOTICE,
  makeIndexAliasNotice,
  resolveDisclosure,
  type ToolDisclosure,
} from "../src/engine/tool-disclosure";
import { indexAliasNotice, invalidSchemaBudget, unknownToolsOptionKeys } from "../src/builder/withers/tools";

/** A value an untyped (plain JS) caller could pass. */
const untyped = (s: string): string => s;
const untypedNumber = (v: unknown): number => v as number;
import { defaultReactiveAgentsConfig, type ReactiveAgentsConfig } from "../src/types";
import { ReactiveAgents, ToolsOptionError, agentConfigToSource } from "../src";
import { asBuilderState } from "../src/builder/withers/_state";

const FLAGS = ["RA_LAZY_TOOLS", "RA_TOOL_DISCOVERY", "RA_TOOL_INDEX"] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const f of FLAGS) {
    saved[f] = process.env[f];
    delete process.env[f];
  }
});
afterEach(() => {
  for (const f of FLAGS) {
    if (saved[f] === undefined) delete process.env[f];
    else process.env[f] = saved[f];
  }
});

const cfg = (patch: Partial<ReactiveAgentsConfig>): ReactiveAgentsConfig =>
  defaultReactiveAgentsConfig("disclosure-pin", patch);

const switches = (c: ReactiveAgentsConfig) => {
  const h = buildRunEnvelopeFromConfig(c).harness;
  return { lazy: h.lazyDisclosure, discovery: h.toolDiscovery, index: h.toolIndex };
};

const disclosureOf = (c: ReactiveAgentsConfig, env: NodeJS.ProcessEnv = {}) =>
  buildRunConfigSnapshot({ config: c, provider: "test", model: "m", lean: false, env }).disclosure;

const AUTO = { lazy: true, discovery: false, index: true };

describe("disclosure mapping onto the internal modes", () => {
  it("auto → auto, all → full, discover → discover, index → auto", () => {
    expect(switches(cfg({ toolDisclosure: "auto" }))).toEqual(AUTO);
    expect(switches(cfg({ toolDisclosure: "all" }))).toEqual({ lazy: false, discovery: false, index: false });
    expect(switches(cfg({ toolDisclosure: "discover" }))).toEqual({ lazy: true, discovery: true, index: false });
    expect(switches(cfg({ toolDisclosure: "index" }))).toEqual(AUTO);
    expect(buildRunEnvelopeFromConfig(cfg({ toolDisclosure: "index" })).harness.disclosureMode).toBe("auto");
  });

  it("unset returns the caller's harness object itself (envelope input byte-identical)", () => {
    const harness = { toolIndex: false };
    const c = cfg({ reasoningOptions: { harness } });
    expect(disclosureHarness(c)).toBe(harness);
    expect(disclosureHarness(cfg({}))).toBeUndefined();
  });

  it("schemaBudget reaches the run's harness as toolSchemaBudget, over a .withHarness value", () => {
    expect(buildRunEnvelopeFromConfig(cfg({ toolSchemaBudget: 2500 })).harness.toolSchemaBudget).toBe(2500);
    const c = cfg({ toolSchemaBudget: 2500, reasoningOptions: { harness: { toolSchemaBudget: 9000 } } });
    expect(buildRunEnvelopeFromConfig(c).harness.toolSchemaBudget).toBe(2500);
    expect(buildRunEnvelopeFromConfig(cfg({})).harness.toolSchemaBudget).toBeUndefined();
  });

  it("focusedTools reaches the envelope rail the allocator pins from", () => {
    expect(buildRunEnvelopeFromConfig(cfg({ focusedTools: ["notion/create-pages"] })).rails.focusedTools).toEqual([
      "notion/create-pages",
    ]);
    expect(buildRunEnvelopeFromConfig(cfg({})).rails.focusedTools).toBeUndefined();
  });
});

describe("precedence: withTools > harness > env > profile > default", () => {
  it("withTools beats .withHarness switches, env flags and the profile", () => {
    process.env["RA_LAZY_TOOLS"] = "1";
    process.env["RA_TOOL_DISCOVERY"] = "1";
    const c = cfg({
      toolDisclosure: "auto",
      reasoningOptions: { harness: { lazyDisclosure: false, toolIndex: false } },
      contextProfile: { toolDisclosureMode: "discover" },
    });
    expect(switches(c)).toEqual(AUTO);
    expect(disclosureOf(c, process.env)).toEqual({ mode: "auto", source: "withTools", schemaBudget: 4000 });
    const all = cfg({ ...c, toolDisclosure: "all" });
    expect(switches(all)).toEqual({ lazy: false, discovery: false, index: false });
    expect(disclosureOf(all, process.env)).toEqual({ mode: "all", source: "withTools", schemaBudget: 4000 });
  });

  it("harness beats env and profile", () => {
    process.env["RA_LAZY_TOOLS"] = "1";
    const c = cfg({
      reasoningOptions: { harness: { lazyDisclosure: false } },
      contextProfile: { toolDisclosureMode: "discover" },
    });
    expect(switches(c).lazy).toBe(false);
    expect(disclosureOf(c, process.env)).toEqual({ mode: "all", source: "harness", schemaBudget: 4000 });
  });

  it("env beats profile", () => {
    process.env["RA_LAZY_TOOLS"] = "0";
    const c = cfg({ contextProfile: { toolDisclosureMode: "discover" } });
    expect(switches(c).lazy).toBe(false);
    expect(disclosureOf(c, process.env)).toEqual({ mode: "all", source: "env", schemaBudget: 4000 });
  });

  it("profile beats the default", () => {
    const c = cfg({ contextProfile: { toolDisclosureMode: "discover" } });
    expect(disclosureOf(c)).toEqual({ mode: "discover", source: "profile", schemaBudget: 4000 });
  });

  it("the default is per tier: auto on local and mid, discover on large and frontier", () => {
    const auto = { mode: "auto", source: "default", schemaBudget: 4000 } as const;
    const discover = { mode: "discover", source: "default", schemaBudget: 4000 } as const;
    expect(disclosureOf(cfg({}))).toEqual(auto);
    expect(disclosureOf(cfg({ provider: "ollama" }))).toEqual(auto);
    for (const [tier, expected, sw] of [
      ["local", auto, AUTO],
      ["mid", auto, AUTO],
      ["large", discover, { lazy: true, discovery: true, index: false }],
      ["frontier", discover, { lazy: true, discovery: true, index: false }],
    ] as const) {
      const c = cfg({ contextProfile: { tier } });
      expect({ tier, d: disclosureOf(c) }).toEqual({ tier, d: expected });
      expect({ tier, s: switches(c) }).toEqual({ tier, s: sw });
      // A profile naming its own tier's default (the builder's auto-resolved
      // profile) still reports source "default".
      expect(disclosureOf(cfg({ contextProfile: { tier, toolDisclosureMode: expected.mode } }))).toEqual(expected);
    }
  });

  it("explicit auto on a large tier wins over its discover default", () => {
    const c = cfg({ toolDisclosure: "auto", contextProfile: { tier: "large" } });
    expect(disclosureOf(c)).toEqual({ mode: "auto", source: "withTools", schemaBudget: 4000 });
    expect(switches(c)).toEqual(AUTO);
    const viaProfile = cfg({ contextProfile: { tier: "large", toolDisclosureMode: "auto" } });
    expect(disclosureOf(viaProfile)).toEqual({ mode: "auto", source: "profile", schemaBudget: 4000 });
    expect(switches(viaProfile)).toEqual(AUTO);
  });

  it("schemaBudget: withTools beats .withHarness and the profile; the profile beats the default", () => {
    const profileOnly = cfg({ contextProfile: { toolSchemaBudget: 6000 } });
    expect(disclosureOf(profileOnly).schemaBudget).toBe(6000);
    const both = cfg({
      toolSchemaBudget: 2000,
      reasoningOptions: { harness: { toolSchemaBudget: 9000 } },
      contextProfile: { toolSchemaBudget: 6000 },
    });
    expect(disclosureOf(both).schemaBudget).toBe(2000);
  });

  it("a switch combination with no named mode is reported as custom", () => {
    const c = cfg({ reasoningOptions: { harness: { lazyDisclosure: true, toolDiscovery: false, toolIndex: false } } });
    expect(resolveDisclosure(c, { lazyDisclosure: true, toolDiscovery: false, toolIndex: false }, {})).toEqual({
      mode: "custom",
      source: "harness",
      schemaBudget: 4000,
    });
  });
});

describe(".withTools({ disclosure, schemaBudget }) builder surface", () => {
  it("stores the value, carries it to toConfig, and rejects an unknown mode with ToolsOptionError", () => {
    const b = ReactiveAgents.create().withTools({ disclosure: "discover" });
    expect(asBuilderState(b)._toolsOptions?.disclosure).toBe("discover");
    expect(b.toConfig().tools?.disclosure).toBe("discover");
    expect(() =>
      ReactiveAgents.create().withTools({ disclosure: untyped("lazy") as ToolDisclosure }),
    ).toThrow(ToolsOptionError);
  });

  it("disclosure 'index' is accepted as an alias of 'auto' and stored as 'auto'", () => {
    const b = ReactiveAgents.create().withTools({ disclosure: "index" });
    expect(asBuilderState(b)._toolsOptions?.disclosure).toBe("auto");
    expect(b.toConfig().tools?.disclosure).toBe("auto");
  });

  it("the 'index' deprecation notice prints once per process", () => {
    const messages: string[] = [];
    const notice = makeIndexAliasNotice((m) => messages.push(m));
    notice("auto");
    expect(notice.fired).toBe(false);
    notice("index");
    notice("index");
    notice("index");
    expect(messages).toEqual([INDEX_ALIAS_NOTICE]);
    expect(notice.fired).toBe(true);
  });

  it("the builder's notice is wired: an 'index' call leaves the process noticer fired", () => {
    const warn = console.warn;
    const lines: string[] = [];
    console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      ReactiveAgents.create().withTools({ disclosure: "index" });
      ReactiveAgents.create().withTools({ disclosure: "index" });
    } finally {
      console.warn = warn;
    }
    expect(indexAliasNotice.fired).toBe(true);
    // At most one line in this process, ever (an earlier file may have printed it).
    expect(lines.filter((l) => l.includes("deprecated")).length).toBeLessThanOrEqual(1);
  });

  it("schemaBudget is stored, serialized and rebuilt (toConfig → fromConfig → toConfig)", async () => {
    const b = ReactiveAgents.create().withTools({ disclosure: "auto", schemaBudget: 3000 });
    expect(asBuilderState(b)._toolsOptions?.schemaBudget).toBe(3000);
    const config = b.toConfig();
    expect(config.tools).toMatchObject({ disclosure: "auto", schemaBudget: 3000 });
    const rebuilt = await ReactiveAgents.fromConfig(config);
    expect(rebuilt.toConfig().tools).toEqual(config.tools);
    expect(agentConfigToSource(config)).toContain("schemaBudget: 3000");
  });

  it("a saved config with disclosure 'index' loads as 'auto'", async () => {
    const rebuilt = await ReactiveAgents.fromConfig({ name: "legacy", provider: "test", tools: { disclosure: "index" } });
    expect(rebuilt.toConfig().tools?.disclosure).toBe("auto");
  });

  it("schemaBudget must be an integer >= 500, else ToolsOptionError naming the range", () => {
    for (const bad of [499, 0, -1, 1000.5, Number.NaN, "4000"]) {
      const call = () => ReactiveAgents.create().withTools({ schemaBudget: untypedNumber(bad) });
      expect(call).toThrow(ToolsOptionError);
      expect(call).toThrow("at least 500");
    }
    expect(invalidSchemaBudget(500)).toBeUndefined();
    expect(invalidSchemaBudget(12_000)).toBeUndefined();
    expect(() => ReactiveAgents.create().withTools({ schemaBudget: 500 })).not.toThrow();
  });

  it("near-miss keys suggest schemaBudget; toolBudget keeps suggesting maxCallsPerTool", () => {
    expect(unknownToolsOptionKeys({ schemaTokens: 1, schemaBudgetTokens: 1, toolBudget: 1 })).toEqual([
      { key: "schemaTokens", suggestion: "schemaBudget" },
      { key: "schemaBudgetTokens", suggestion: "schemaBudget" },
      { key: "toolBudget", suggestion: "maxCallsPerTool" },
    ]);
    expect(unknownToolsOptionKeys({ schemaBudget: 4000 })).toEqual([]);
  });
  // End-to-end (builder → engine config → run-started.config.disclosure) is
  // pinned by the trace test in run-config-origin-aborted.test.ts.
});

describe("schemaBudget end to end: the kernel's allocator bills against the resolved budget", () => {
  /** run-started.config.disclosure and the first tool-surface-resolved allocation budget. */
  const traced = async (
    configure: (b: ReturnType<typeof ReactiveAgents.create>) => ReturnType<typeof ReactiveAgents.create>,
  ): Promise<{ readonly disclosure: unknown; readonly budget: unknown }> => {
    const dir = mkdtempSync(join(tmpdir(), "ra-schema-budget-"));
    try {
      const probe = tool("sql-query", "Run a read-only SQL query", {
        params: { input: { type: "string", required: true, description: "query" } },
        handler: () => "answer=42",
      });
      const agent = await configure(
        ReactiveAgents.create()
          .withName("schema-budget")
          .withProvider("test")
          .withModel("test")
          .withTestScenario([{ text: "FINAL ANSWER: 42." }] as never)
          .withTools({ tools: [probe] } as never)
          .withReasoning({ defaultStrategy: "reactive" })
          .withMaxIterations(2)
          .withTracing({ dir }),
      ).build();
      await agent.run("Run SELECT 1 with sql-query.");
      await agent.dispose();
      let disclosure: unknown;
      let budget: unknown;
      for (const f of readdirSync(dir)) {
        for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
          if (!line.trim()) continue;
          const e = JSON.parse(line) as {
            kind?: string;
            config?: { disclosure?: unknown };
            allocation?: { budget?: unknown };
          };
          if (e.kind === "run-started" && disclosure === undefined) disclosure = e.config?.disclosure;
          if (e.kind === "tool-surface-resolved" && budget === undefined) budget = e.allocation?.budget;
        }
      }
      return { disclosure, budget };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("withTools({ schemaBudget }) beats contextProfile.toolSchemaBudget at the kernel and on run-started", async () => {
    const r = await traced((b) => b.withTools({ schemaBudget: 2000 }).withContextProfile({ toolSchemaBudget: 6000 }));
    expect(r.disclosure).toEqual({ mode: "auto", source: "default", schemaBudget: 2000 });
    expect(r.budget).toBe(2000);
  }, 20000);

  it("contextProfile.toolSchemaBudget is read when withTools sets none; default is 4,000", async () => {
    expect((await traced((b) => b.withContextProfile({ toolSchemaBudget: 6000 }))).budget).toBe(6000);
    const d = await traced((b) => b);
    expect(d.budget).toBe(4000);
    expect(d.disclosure).toEqual({ mode: "auto", source: "default", schemaBudget: 4000 });
  }, 20000);
});
