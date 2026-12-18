import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CONFIG_PATH = join(REPO_ROOT, "context7.json");

/** Context7 hard indexing ceiling (tokens). */
const CONTEXT7_MAX_TOKENS = 1_000_000;
/** Comfortable headroom budget so future doc growth does not trip the 1M ceiling. */
const CONTEXT7_TARGET_BUDGET_TOKENS = 650_000;

const ALLOWED_KEYS = new Set([
  "$schema",
  "url",
  "public_key",
  "projectTitle",
  "description",
  "branch",
  "folders",
  "excludeFolders",
  "excludeFiles",
  "rules",
  "previousVersions",
]);

interface Context7Config {
  readonly $schema?: string;
  readonly url?: string;
  readonly public_key?: string;
  readonly projectTitle?: string;
  readonly description?: string;
  readonly folders?: readonly string[];
  readonly excludeFolders?: readonly string[];
  readonly excludeFiles?: readonly string[];
  readonly rules?: readonly string[];
}

function loadConfig(): Context7Config {
  const raw = readFileSync(CONFIG_PATH, "utf8");
  return JSON.parse(raw) as Context7Config;
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function isExcludedFolder(relPath: string, excludeFolders: readonly string[]): boolean {
  const norm = normalizeRel(relPath);
  const segments = norm.split("/");
  for (const pattern of excludeFolders) {
    const clean = normalizeRel(pattern);
    if (!clean) continue;
    if (clean.includes("/")) {
      if (norm === clean || norm.startsWith(`${clean}/`)) return true;
    } else if (segments.includes(clean)) {
      return true;
    }
  }
  return false;
}

function isExcludedFile(relPath: string, excludeFiles: readonly string[]): boolean {
  const norm = normalizeRel(relPath);
  const name = basename(norm);
  for (const pattern of excludeFiles) {
    const clean = normalizeRel(pattern);
    if (!clean) continue;
    if (clean.includes("/")) {
      if (norm === clean) return true;
    } else if (name === clean) {
      return true;
    }
  }
  return false;
}

function collectIndexedFiles(config: Context7Config): string[] {
  const folders = config.folders ?? [];
  const excludeFolders = config.excludeFolders ?? [];
  const excludeFiles = config.excludeFiles ?? [];
  const matched = new Set<string>();

  function walk(absDir: string): void {
    const relDir = normalizeRel(relative(REPO_ROOT, absDir));
    if (relDir && isExcludedFolder(relDir, excludeFolders)) return;

    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const absChild = join(absDir, entry.name);
      const relChild = normalizeRel(relative(REPO_ROOT, absChild));
      if (entry.isDirectory()) {
        if (!isExcludedFolder(relChild, excludeFolders)) {
          walk(absChild);
        }
      } else if (entry.isFile()) {
        if (!isExcludedFile(relChild, excludeFiles)) {
          matched.add(relChild);
        }
      }
    }
  }

  for (const folder of folders) {
    const absFolder = resolve(REPO_ROOT, folder);
    if (existsSync(absFolder) && statSync(absFolder).isDirectory()) {
      walk(absFolder);
    }
  }

  return [...matched].sort();
}

describe("context7.json configuration", () => {
  it("parses cleanly and contains only valid Context7 schema keys", () => {
    const config = loadConfig();
    expect(typeof config).toBe("object");
    expect(config).not.toBeNull();

    for (const key of Object.keys(config)) {
      expect(ALLOWED_KEYS.has(key)).toBe(true);
    }

    expect(config.url).toBe("https://context7.com/tylerjrbuell/reactive-agents-ts");
    expect(typeof config.public_key).toBe("string");
    expect(config.public_key?.length).toBeGreaterThan(0);
    expect(config.projectTitle).toBe("Reactive Agents");
    expect(Array.isArray(config.folders)).toBe(true);
    expect(Array.isArray(config.excludeFolders)).toBe(true);
    expect(Array.isArray(config.excludeFiles)).toBe(true);
  });

  it("declares only folders that exist as directories in the repo", () => {
    const config = loadConfig();
    const folders = config.folders ?? [];
    expect(folders.length).toBeGreaterThan(0);

    for (const folder of folders) {
      const absPath = resolve(REPO_ROOT, folder);
      expect(existsSync(absPath)).toBe(true);
      expect(statSync(absPath).isDirectory()).toBe(true);
    }
  });

  it("indexes core developer docs while excluding non-core bloat folders and release notes", () => {
    const config = loadConfig();
    const matched = collectIndexedFiles(config);

    // Core developer docs must be represented
    expect(matched.some((f) => f.startsWith("apps/docs/src/content/docs/concepts/"))).toBe(true);
    expect(matched.some((f) => f.startsWith("apps/docs/src/content/docs/guides/"))).toBe(true);
    expect(matched.some((f) => f.startsWith("apps/docs/src/content/docs/features/"))).toBe(true);
    expect(matched.some((f) => f.startsWith("apps/docs/src/content/docs/reference/"))).toBe(true);
    expect(matched.length).toBeGreaterThanOrEqual(100);

    // Non-core / high-bloat directories and release notes must be excluded
    expect(matched.some((f) => f.startsWith("apps/docs/skills/"))).toBe(false);
    expect(matched.some((f) => f.startsWith("apps/docs/src/content/docs/cookbook/"))).toBe(false);
    expect(matched.some((f) => f.startsWith("apps/docs/src/content/docs/guides/whats-new/"))).toBe(false);
    expect(matched.includes("apps/docs/src/content/docs/guides/whats-new.mdx")).toBe(false);
    expect(matched.some((f) => basename(f) === "CHANGELOG.md")).toBe(false);
    expect(matched.some((f) => basename(f) === "404.mdx")).toBe(false);
  });

  it("keeps estimated indexed token count well under Context7's 1M-token limit", () => {
    const config = loadConfig();
    const matched = collectIndexedFiles(config);

    let totalChars = 0;
    for (const relPath of matched) {
      totalChars += readFileSync(join(REPO_ROOT, relPath), "utf8").length;
    }

    const estimatedTokens = Math.ceil(totalChars / 4);
    expect(estimatedTokens).toBeGreaterThan(100_000);
    expect(estimatedTokens).toBeLessThan(CONTEXT7_TARGET_BUDGET_TOKENS);
    expect(estimatedTokens).toBeLessThan(CONTEXT7_MAX_TOKENS);
  });
});
