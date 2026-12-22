import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  cortexBuiltinSkillsDir,
  discoverSkillDirectoryPaths,
  discoverSkillDirectoryPathsFromBases,
  getCortexAppRoot,
  SKILL_DIRECTORY_CANDIDATES,
} from "../services/skill-directories.js";

describe("discoverSkillDirectoryPaths", () => {
  test("returns empty when no candidate dirs exist under an isolated base", async () => {
    const base = join(process.cwd(), `tmp-skill-empty-${Date.now()}`);
    try {
      expect(discoverSkillDirectoryPathsFromBases([base])).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("returns relative paths for candidates that exist as directories", async () => {
    const base = join(process.cwd(), `tmp-skill-found-${Date.now()}`);
    await mkdir(join(base, ".agents", "skills"), { recursive: true });
    await mkdir(join(base, ".claude", "skills"), { recursive: true });
    await mkdir(join(base, "skills"), { recursive: true });
    await mkdir(join(base, "apps", "cortex", ".agents", "skills"), { recursive: true });
    try {
      const found = discoverSkillDirectoryPathsFromBases([base]);
      expect(found[0]).toBe(".agents/skills");
      expect(found).toContain(".claude/skills");
      expect(found).toContain("skills");
      expect(found).toContain("apps/cortex/.agents/skills");
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("SKILL_DIRECTORY_CANDIDATES is stable for Lab copy", () => {
    expect(SKILL_DIRECTORY_CANDIDATES.length).toBeGreaterThan(0);
  });

  test("cortexBuiltinSkillsDir resolves to the bundled Cortex .agents/skills directory", () => {
    const dir = cortexBuiltinSkillsDir();
    expect(dir).toBe(join(getCortexAppRoot(), ".agents", "skills"));
    expect(existsSync(join(dir, "cortex-orchestration", "SKILL.md"))).toBe(true);
  });
});
