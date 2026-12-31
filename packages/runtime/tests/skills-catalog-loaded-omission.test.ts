// Run: bun test packages/runtime/tests/skills-catalog-loaded-omission.test.ts --timeout 20000
//
// Item 244: a skill injected in full (pinned or auto-activated) must not also
// appear in the `<available_skills>` catalog with an instruction to load it.
// `resolveRunSkills` renders the catalog only from skills not in
// `resolved.autoActivate`; `resolved.catalog` / `activatable` stay whole so
// `activate-skill` still answers "already loaded".
//
// RED-ON-CUT: render `resolved.catalog` unfiltered in skill-resolve.ts and
// cases (a) and (b) fail.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { AgentId, generateTaskId, type SkillRecord, type Task } from "@reactive-agents/core";
import { SkillResolverService, type ActivatableSkill } from "@reactive-agents/reactive-intelligence";
import { ToolService } from "@reactive-agents/tools";
import { resolveRunSkills } from "../src/engine/bootstrap/skill-resolve.js";
import { AgentSkills, SKILLS_ACTIVATE_CONTEXT_KEY } from "../src/runtime-skills-layer.js";
import { defaultReactiveAgentsConfig } from "../src/types.js";

const record = (name: string): SkillRecord => ({
  id: name,
  name,
  description: name,
  agentId: "a",
  source: "installed",
  instructions: `${name} body`,
  version: 1,
  versionHistory: [],
  config: { strategy: "reactive", temperature: 0.7, maxIterations: 5, promptTemplateId: "default", systemPromptTokens: 0, compressionEnabled: false },
  evolutionMode: "locked",
  confidence: "trusted",
  successRate: 0,
  useCount: 0,
  refinementCount: 0,
  taskCategories: [],
  modelAffinities: [],
  base: null,
  avgPostActivationEntropyDelta: 0,
  avgConvergenceIteration: 0,
  convergenceSpeedTrend: [],
  conflictsWith: [],
  lastActivatedAt: null,
  lastRefinedAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  contentVariants: { full: `${name} body`, summary: null, condensed: null },
});

const activatable = (name: string): ActivatableSkill => ({
  body: `${name} body`,
  sha256: "0".repeat(64),
  version: 1,
  source: "learned",
});

/** Stub resolver: all skills in the catalog, `autoActivate` fixed by the caller; the run's pins are added by `withRunPins`. */
const resolveWith = (names: readonly string[], autoActivate: readonly string[], runPins: readonly string[] = []) => {
  const catalog = names.map(record);
  const resolver = Layer.succeed(SkillResolverService, {
    resolve: () =>
      Effect.succeed({
        all: catalog,
        autoActivate: catalog.filter((s) => autoActivate.includes(s.name)),
        catalog,
        activatable: new Map(names.map((n) => [n, activatable(n)])),
      }),
    generateCatalogXml: (skills) =>
      `<available_skills>${skills.map((s) => `<skill name="${s.name}"/>`).join("")}</available_skills>`,
  });
  const settings = Layer.succeed(AgentSkills, { paths: [], activate: [], global: false, fallbackRoot: process.cwd() });
  const task: Task = {
    id: generateTaskId(),
    agentId: Schema.decodeSync(AgentId)("skills-omit"),
    type: "query",
    input: { question: "Say hello." },
    priority: "medium",
    status: "pending",
    metadata: { tags: [], context: { [SKILLS_ACTIVATE_CONTEXT_KEY]: [...runPins] } },
    createdAt: new Date(),
  };
  return Effect.runPromise(
    resolveRunSkills({ task, config: defaultReactiveAgentsConfig("skills-omit"), modelId: "test" }).pipe(
      Effect.provide(Layer.merge(resolver, settings)),
    ),
  );
};

describe("catalog omits skills already loaded in full", () => {
  it("(a) every skill pinned: catalogXml is empty, activatable stays whole", async () => {
    const run = await resolveWith(["a", "b"], ["a"], ["b"]);
    expect(run?.catalogXml).toBe("");
    expect(run?.catalogXml).not.toContain("available_skills");
    expect(run?.resolved.catalog.map((s) => s.name)).toEqual(["a", "b"]);
    expect(run?.activatable.map((e) => e.name)).toEqual(["a", "b"]);
  });

  it("(b) mix of loaded and unloaded: only unloaded skills are listed", async () => {
    const run = await resolveWith(["a", "b", "c"], ["a"], ["b"]);
    expect(run?.catalogXml).toContain('name="c"');
    expect(run?.catalogXml).not.toContain('name="a"');
    expect(run?.catalogXml).not.toContain('name="b"');
    expect(run?.resolved.catalog).toHaveLength(3);
  });

  it("(c) catalogXml is byte-stable across calls with the same inputs", async () => {
    const first = await resolveWith(["a", "b", "c"], ["a"], ["b"]);
    const second = await resolveWith(["a", "b", "c"], ["a"], ["b"]);
    expect(first?.catalogXml).toBe(second?.catalogXml ?? "");
    expect(first?.catalogXml.length).toBeGreaterThan(0);
  });

  it("(d) active skills render as compact stubs without verbose <skill status=\"active\"> XML", async () => {
    const run = await resolveWith(["z-skill", "a-skill", "c-skill"], ["z-skill"], ["a-skill"]);
    expect(run?.catalogXml).not.toContain('status="active"');
    expect(run?.catalogXml).toContain("; active: a-skill, z-skill</available_skills>");
    expect((run?.catalogXml ?? "").length).toBeLessThanOrEqual(650);
  });

  it("(e) multi-line catalog with active skills stays <= 650 chars and compacts when overflowing", async () => {
    const mkTask = (runPins: readonly string[]): Task => ({
      id: generateTaskId(),
      agentId: Schema.decodeSync(AgentId)("skills-compact"),
      type: "query",
      input: { question: "Help me." },
      priority: "medium",
      status: "pending",
      metadata: { tags: [], context: { [SKILLS_ACTIVATE_CONTEXT_KEY]: [...runPins] } },
      createdAt: new Date(),
    });
    const settings = Layer.succeed(AgentSkills, { paths: [], activate: [], global: false, fallbackRoot: process.cwd() });

    // Small multi-line catalog (fits within 650 chars with active line)
    const smallNames = ["alpha", "beta", "gamma"];
    const smallCatalog = smallNames.map(record);
    const smallResolver = Layer.succeed(SkillResolverService, {
      resolve: () =>
        Effect.succeed({
          all: smallCatalog,
          autoActivate: [smallCatalog[2]!],
          catalog: smallCatalog,
          activatable: new Map(smallNames.map((n) => [n, activatable(n)])),
        }),
      generateCatalogXml: (skills) =>
        `<available_skills>\n${skills.map((s) => `- \`${s.name}\`: ${s.description}`).join("\n")}\n</available_skills>`,
    });
    const smallRun = await Effect.runPromise(
      resolveRunSkills({ task: mkTask(["alpha"]), config: defaultReactiveAgentsConfig("skills-compact"), modelId: "test" }).pipe(
        Effect.provide(Layer.merge(smallResolver, settings)),
      ),
    );
    expect(smallRun?.catalogXml).not.toContain('status="active"');
    expect(smallRun?.catalogXml).toContain("\nactive: alpha, gamma\n</available_skills>");
    expect((smallRun?.catalogXml ?? "").length).toBeLessThanOrEqual(650);

    // Larger multi-line catalog that would exceed 650 chars once active line is appended
    const bigNames = Array.from({ length: 8 }, (_, i) => `skill-${i + 1}`);
    const bigCatalog = bigNames.map((name) => ({
      ...record(name),
      description: `Detailed operational guide for ${name} covering architecture, verification, and diagnostics.`,
    }));
    const bigResolver = Layer.succeed(SkillResolverService, {
      resolve: () =>
        Effect.succeed({
          all: bigCatalog,
          autoActivate: [bigCatalog[7]!],
          catalog: bigCatalog,
          activatable: new Map(bigNames.map((n) => [n, activatable(n)])),
        }),
      generateCatalogXml: (skills) =>
        `<available_skills>\n${skills.map((s) => `- \`${s.name}\`: ${s.description}`).join("\n")}\n</available_skills>`,
    });
    const bigRun = await Effect.runPromise(
      resolveRunSkills({ task: mkTask(["skill-1"]), config: defaultReactiveAgentsConfig("skills-compact"), modelId: "test" }).pipe(
        Effect.provide(Layer.merge(bigResolver, settings)),
      ),
    );
    expect(bigRun?.catalogXml).not.toContain('status="active"');
    expect(bigRun?.catalogXml).toContain('<available_skills count="6">activate-skill accepts any of:');
    expect(bigRun?.catalogXml).toContain("; active: skill-1, skill-8</available_skills>");
    expect((bigRun?.catalogXml ?? "").length).toBeLessThanOrEqual(650);
  });
});

describe("resolveRunSkills progressiveDisclosure wiring", () => {
  const mkResolver = (seen: Array<boolean | undefined>) => {
    const catalog = [record("a")];
    return Layer.succeed(SkillResolverService, {
      resolve: (params) => {
        seen.push(params.progressiveDisclosure);
        return Effect.succeed({
          all: catalog,
          autoActivate: [],
          catalog,
          activatable: new Map([["a", activatable("a")]]),
        });
      },
      generateCatalogXml: (skills) =>
        `<available_skills>${skills.map((s) => `<skill name="${s.name}"/>`).join("")}</available_skills>`,
    });
  };

  const stubToolService = Layer.succeed(ToolService, {} as ToolService["Type"]);
  const settings = Layer.succeed(AgentSkills, { paths: [], activate: [], global: false, fallbackRoot: process.cwd() });
  const task: Task = {
    id: generateTaskId(),
    agentId: Schema.decodeSync(AgentId)("skills-pd"),
    type: "query",
    input: { question: "Say hello." },
    priority: "medium",
    status: "pending",
    metadata: { tags: [] },
    createdAt: new Date(),
  };

  it("passes progressiveDisclosure: true when ToolService is registered and activate-skill is not forbidden", async () => {
    const seen: Array<boolean | undefined> = [];
    await Effect.runPromise(
      resolveRunSkills({ task, config: defaultReactiveAgentsConfig("skills-pd"), modelId: "test" }).pipe(
        Effect.provide(Layer.mergeAll(mkResolver(seen), settings, stubToolService)),
      ),
    );
    expect(seen).toEqual([true]);
  });

  it("omits progressiveDisclosure when ToolService is absent (non-tool prompt mode)", async () => {
    const seen: Array<boolean | undefined> = [];
    await Effect.runPromise(
      resolveRunSkills({ task, config: defaultReactiveAgentsConfig("skills-pd"), modelId: "test" }).pipe(
        Effect.provide(Layer.merge(mkResolver(seen), settings)),
      ),
    );
    expect(seen).toEqual([undefined]);
  });

  it("omits progressiveDisclosure when activate-skill is in config.forbiddenTools", async () => {
    const seen: Array<boolean | undefined> = [];
    const config = { ...defaultReactiveAgentsConfig("skills-pd"), forbiddenTools: ["activate-skill"] };
    await Effect.runPromise(
      resolveRunSkills({ task, config, modelId: "test" }).pipe(
        Effect.provide(Layer.mergeAll(mkResolver(seen), settings, stubToolService)),
      ),
    );
    expect(seen).toEqual([undefined]);
  });
});
