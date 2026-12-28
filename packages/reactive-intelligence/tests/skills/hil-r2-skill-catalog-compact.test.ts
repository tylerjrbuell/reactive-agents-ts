// Run: bun run repo test packages/reactive-intelligence/tests/skills/hil-r2-skill-catalog-compact.test.ts
//
// Tier A red-on-cut pin for HIL Round 2: compact <available_skills> catalog.
// Phase 0 baseline measured 3,152 tokens for a 25-skill verbose XML catalog.
// Compacting to 1-line terse Markdown bullets (`- \`name\`: <concise <=100 chars>`)
// keeps 25 realistic skills <= 1,200 est. tokens (target <= 1,000).
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import type { SkillRecord, SkillFragmentConfig } from "@reactive-agents/core";
import { SkillResolverService, makeSkillResolverService } from "../../src/skills/skill-resolver.js";

const defaultConfig: SkillFragmentConfig = {
  strategy: "reactive",
  temperature: 0.7,
  maxIterations: 5,
  promptTemplateId: "default",
  systemPromptTokens: 0,
  compressionEnabled: false,
};

function makeRealisticSkills(count: number): SkillRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `installed-skill-${i + 1}`,
    name: `workspace-skill-${String(i + 1).padStart(2, "0")}`,
    description:
      `Use this skill whenever the user asks to perform multi-step workflow #${i + 1} across ` +
      `TypeScript packages, Effect-TS services, verification gates, and structured reports. ` +
      `Includes full checklists, examples, and troubleshooting notes for edge cases.`,
    agentId: "global",
    source: "installed",
    instructions: `# Skill ${i + 1}\nDetailed procedure.`,
    version: 1,
    versionHistory: [],
    config: defaultConfig,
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
    createdAt: new Date(),
    updatedAt: new Date(),
    contentVariants: { full: `# Skill ${i + 1}`, summary: null, condensed: null },
  }));
}

describe("HIL R2 — compact <available_skills> catalog", () => {
  it("formats 25 realistic skills as 1-line terse Markdown bullets <= 1,200 est. tokens (target <= 1,000)", async () => {
    const layer = makeSkillResolverService({ customPaths: [], agentId: "agent-1" });
    const xml = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const resolver = yield* SkillResolverService;
          return resolver.generateCatalogXml(makeRealisticSkills(25));
        }),
        layer,
      ),
    );

    expect(xml.startsWith("<available_skills>")).toBe(true);
    expect(xml.endsWith("</available_skills>")).toBe(true);
    expect(xml).not.toContain("<skill>");
    expect(xml).not.toContain("<source>");
    expect(xml).not.toContain("<confidence>");

    const bulletLines = xml
      .split("\n")
      .filter((line) => line.startsWith("- `"));
    expect(bulletLines).toHaveLength(25);
    for (const line of bulletLines) {
      const colonIdx = line.indexOf("`: ");
      expect(colonIdx).toBeGreaterThan(2);
      const desc = line.slice(colonIdx + 3);
      expect(desc.length).toBeLessThanOrEqual(100);
      expect(desc.includes("\n")).toBe(false);
    }

    const estTokens = Math.ceil(xml.length / 4);
    expect(estTokens).toBeLessThanOrEqual(1_200);
    expect(estTokens).toBeLessThanOrEqual(1_000);
  }, 15000);
});
