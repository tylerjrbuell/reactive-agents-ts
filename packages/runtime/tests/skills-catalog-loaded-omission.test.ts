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
});
