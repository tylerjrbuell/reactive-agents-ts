import { statSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Relative paths (from each **scan base**) checked for open-skill packages:
 * each immediate subfolder may contain `SKILL.md` (agentskills.io-style YAML + markdown).
 *
 * **Canonical layout (Open Agent Skills):** `.agents/skills/<skill-name>/SKILL.md`
 * — put agent-owned skills here first. Additional roots are common monorepo / tooling paths.
 *
 * Order matters for UI: the first existing roots are listed first in Lab.
 */
export const SKILL_DIRECTORY_CANDIDATES = [
  ".agents/skills",
  "skills",
  ".claude/skills",
  /** When the scan base is the monorepo root, Cortex’s bundled example skills */
  "apps/cortex/.agents/skills",
] as const;

function hasDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Absolute path to the `apps/cortex` package root, derived from this module.
 * Works both from source (`server/services/skill-directories.ts`) and bundled `dist/index.js`
 * (including published `@reactive-agents/cortex` installs), so built-in skill discovery
 * still works when `process.cwd()` or the active workspace is outside the repo.
 */
export function getCortexAppRoot(): string {
  let cursor = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 4; depth++) {
    if (hasDir(join(cursor, ".agents", "skills"))) {
      return normalize(resolve(cursor));
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return normalize(resolve(fileURLToPath(new URL("../..", import.meta.url))));
}

/**
 * Absolute path to Cortex's bundled built-in skills directory (`<cortexAppRoot>/.agents/skills`).
 * Contains built-in skills (`cortex-orchestration`, `cortex-runs`, `cortex-inbox`, `cortex-mcp`,
 * `cortex-settings`, `cortex-lab`) that remain available across every workspace.
 */
export function cortexBuiltinSkillsDir(): string {
  return normalize(join(getCortexAppRoot(), ".agents", "skills"));
}

/**
 * Bases used when scanning for skill directory candidates.
 * - `process.cwd()` — normal CLI / `bun start` from a project folder
 * - Cortex app root — always includes `apps/cortex/.agents/skills` etc. regardless of cwd
 * - optional `CORTEX_SKILL_SCAN_ROOT` — extra absolute path (advanced)
 */
export function getSkillScanBases(primaryCwd: string = process.cwd()): string[] {
  const extra = process.env.CORTEX_SKILL_SCAN_ROOT?.trim();
  const raw = [extra, primaryCwd, getCortexAppRoot()].filter(
    (b): b is string => typeof b === "string" && b.length > 0,
  );
  const seen = new Set<string>();
  return raw.map((b) => normalize(resolve(b))).filter((b) => {
    if (seen.has(b)) return false;
    seen.add(b);
    return true;
  });
}

/** Absolute paths of each existing skill *root* (e.g. `…/.agents/skills`), deduped. */
export function absoluteSkillDirectoryPaths(): string[] {
  const roots = new Set<string>();
  for (const base of getSkillScanBases()) {
    for (const rel of SKILL_DIRECTORY_CANDIDATES) {
      const abs = resolve(base, rel);
      try {
        if (statSync(abs).isDirectory()) roots.add(normalize(abs));
      } catch {
        /* missing */
      }
    }
  }
  return [...roots];
}

/**
 * Candidate relative paths (e.g. `.agents/skills`) that exist under the given absolute bases.
 * For tests that need an isolated filesystem view without the Cortex package root.
 */
export function discoverSkillDirectoryPathsFromBases(bases: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const base of bases) {
    const normBase = normalize(resolve(base));
    for (const rel of SKILL_DIRECTORY_CANDIDATES) {
      const abs = join(normBase, rel);
      try {
        if (statSync(abs).isDirectory()) {
          if (!seen.has(rel)) {
            seen.add(rel);
            out.push(rel);
          }
        }
      } catch {
        /* not found or not accessible */
      }
    }
  }
  return out;
}

/**
 * Candidate relative paths (e.g. `.agents/skills`) that exist under at least one scan base
 * (`cwd`, Cortex app root, optional `CORTEX_SKILL_SCAN_ROOT`).
 */
export function discoverSkillDirectoryPaths(cwd: string = process.cwd()): string[] {
  return discoverSkillDirectoryPathsFromBases(getSkillScanBases(cwd));
}
