// packages/testing/src/gate/registry.ts
//
// Auto-discovery of ScenarioModules via filesystem glob. Spec §6.5.1:
// adding/removing a scenario must be a single-file drop-in, never a
// registry edit.
//
// The discovery happens once per process (lazy + cached) so repeated
// `bun run gate:check` invocations don't re-glob.

import { existsSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";
import { REPO_ROOT } from "./repo-root.js";
import type { ScenarioModule } from "./types.js";

const DEFAULT_SCENARIOS_DIR = join(
  REPO_ROOT,
  "packages",
  "testing",
  "src",
  "gate",
  "scenarios",
);

let cached: readonly ScenarioModule[] | null = null;

/**
 * Discover and load every scenario module from the gate's scenarios
 * directory. Modules must:
 *   1. Live at `scenarios/<id>.ts`
 *   2. Export a `scenario: ScenarioModule` whose `id` matches the filename
 *
 * Filename / id mismatch surfaces as a thrown error at gate-load time so
 * health tracking can attribute regressions correctly across renames.
 *
 * @param scenariosDir - Optional directory override (defaults to the repo's
 *   `packages/testing/src/gate/scenarios` via {@link REPO_ROOT}). When omitted
 *   outside a monorepo checkout (e.g. a published npm install where the
 *   internal scenarios directory is not shipped), returns `[]`.
 */
export async function discoverScenarios(
  scenariosDir?: string,
): Promise<readonly ScenarioModule[]> {
  if (scenariosDir === undefined && cached !== null) return cached;

  const dir = scenariosDir ?? DEFAULT_SCENARIOS_DIR;
  if (scenariosDir === undefined && !existsSync(dir)) {
    return [];
  }

  const files = readdirSync(dir).filter(
    (f) =>
      f.endsWith(".ts") &&
      !f.endsWith(".d.ts") &&
      !f.endsWith(".test.ts") &&
      // `cf-TODO-*` scaffolds (once emitted by the retired `gate:propose --emit`)
      // aren't real scenarios — they are TODO reminders. Excluded from discovery so the
      // baseline stays clean until a developer fills one in and renames it.
      !f.startsWith("cf-TODO-"),
  );

  const scenarios: ScenarioModule[] = [];
  for (const file of files) {
    const idFromFile = basename(file, ".ts");
    const mod = (await import(join(dir, file))) as {
      readonly scenario?: ScenarioModule;
    };
    if (!mod.scenario) {
      throw new Error(
        `Gate scenario file ${file} does not export \`scenario: ScenarioModule\`. ` +
          `Every file in scenarios/ must export this binding.`,
      );
    }
    if (mod.scenario.id !== idFromFile) {
      throw new Error(
        `Gate scenario id/filename mismatch: file=${file} declares id=${mod.scenario.id}. ` +
          `Rename the file or change the \`id\` field so they match — health tracking ` +
          `relies on this to attribute regressions correctly.`,
      );
    }
    scenarios.push(mod.scenario);
  }

  // Sort by id so deterministic ordering across all reads — JSON diffs stay stable.
  scenarios.sort((a, b) => a.id.localeCompare(b.id));
  if (scenariosDir === undefined) {
    cached = scenarios;
  }
  return scenarios;
}

/**
 * Validate that no two scenarios target the same weakness. Multiple
 * scenarios per weakness suggest redundancy worth consolidating; absence
 * of coverage for a weakness in the improvement ledger suggests new scenarios
 * are needed. Both signals surface during harness-improvement-loop
 * sessions via `bun run gate:health`.
 */
export function summarizeCoverage(
  scenarios: readonly ScenarioModule[],
): { coverage: Record<string, readonly string[]>; redundancy: readonly string[] } {
  const byWeakness: Record<string, string[]> = {};
  for (const s of scenarios) {
    (byWeakness[s.targetedWeakness] ??= []).push(s.id);
  }
  const redundancy = Object.entries(byWeakness)
    .filter(([, ids]) => ids.length > 1)
    .map(([weakness]) => weakness);
  return { coverage: byWeakness, redundancy };
}
