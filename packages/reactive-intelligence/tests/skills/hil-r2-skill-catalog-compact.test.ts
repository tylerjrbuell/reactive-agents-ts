// Run: bun run repo test packages/reactive-intelligence/tests/skills/hil-r2-skill-catalog-compact.test.ts
//
// Tier A red-on-cut pin for HIL Round 2 + Path C Wave 4: compact <available_skills> catalog.
// Small skill sets (<= 1,200 chars) keep 1-line terse Markdown bullets (`- \`name\`: <concise <=100 chars>`).
// Large repo-scale catalogs (> 1,200 chars, e.g. 25–29 skills) switch deterministically to a sorted
// name-only index `<available_skills count="N">activate-skill accepts any of: ...</available_skills>`
// staying <= 800 chars (<= 200 est. tokens).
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

async function renderCatalog(skills: readonly SkillRecord[]): Promise<string> {
  const layer = makeSkillResolverService({ customPaths: [], agentId: "agent-1" });
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const resolver = yield* SkillResolverService;
        return resolver.generateCatalogXml(skills);
      }),
      layer,
    ),
  );
}

describe("HIL R2 + Path C Wave 4 — compact <available_skills> catalog", () => {
  it("keeps 1-line terse Markdown descriptions for small skill sets <= 1,200 chars", async () => {
    const xml = await renderCatalog(makeRealisticSkills(5));

    expect(xml.startsWith("<available_skills>\n")).toBe(true);
    expect(xml.endsWith("\n</available_skills>")).toBe(true);
    expect(xml.length).toBeLessThanOrEqual(1_200);
    expect(xml).not.toContain("<skill>");
    expect(xml).not.toContain("<source>");
    expect(xml).not.toContain("<confidence>");

    const bulletLines = xml
      .split("\n")
      .filter((line) => line.startsWith("- `"));
    expect(bulletLines).toHaveLength(5);
    for (const line of bulletLines) {
      const colonIdx = line.indexOf("`: ");
      expect(colonIdx).toBeGreaterThan(2);
      const desc = line.slice(colonIdx + 3);
      expect(desc.length).toBeLessThanOrEqual(100);
      expect(desc.includes("\n")).toBe(false);
    }
  }, 15000);

  it("switches 25 and 29 repo-scale skills (> 1,200 chars) to sorted name-only index <= 800 chars (<= 200 est. tokens)", async () => {
    for (const count of [25, 29]) {
      const skills = makeRealisticSkills(count);
      const xml = await renderCatalog(skills);
      const expectedNames = skills.map((s) => s.name).sort((a, b) => a.localeCompare(b));

      expect(xml).toBe(
        `<available_skills count="${count}">activate-skill accepts any of: ${expectedNames.join(", ")}</available_skills>`,
      );
      expect(xml.length).toBeLessThanOrEqual(800);
      expect(Math.ceil(xml.length / 4)).toBeLessThanOrEqual(200);
      expect(xml).not.toContain("- `");
    }
  }, 15000);

  it("is deterministic regardless of input order and deduplicates skill names in compact index mode", async () => {
    const forward = makeRealisticSkills(29);
    const reversed = [...forward].reverse();
    const withDupes = [...reversed, forward[0]!, forward[10]!];

    const xmlForward = await renderCatalog(forward);
    const xmlReversed = await renderCatalog(reversed);
    const xmlWithDupes = await renderCatalog(withDupes);

    expect(xmlReversed).toBe(xmlForward);
    expect(xmlWithDupes).toBe(xmlForward);
    expect(xmlForward.startsWith('<available_skills count="29">')).toBe(true);
  }, 15000);
});
