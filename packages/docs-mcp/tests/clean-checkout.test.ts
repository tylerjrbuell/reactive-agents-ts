import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { collectContent, CONTENT_SOURCES } from "../src/build/collect.js";
import { DOCS_SITE_SOURCES, fillUnresolvedMetrics, loadSiteMetrics, UNRESOLVED_METRIC } from "../src/build/docs-site.js";
import type { ContentBundle } from "../src/content.js";

/**
 * The rule these tests pin: the content build takes no gitignored input, so it runs in a fresh clone or
 * worktree. It once read `apps/docs/src/data/metrics.json`, which the docs site's `prebuild` writes and
 * git ignores; every fresh checkout then failed with "source missing".
 */

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const IGNORED_METRICS = "apps/docs/src/data/metrics.json";

/** True when git ignores `rel` (exit 0 from `git check-ignore`). */
const isGitIgnored = (rel: string): boolean => spawnSync("git", ["check-ignore", "-q", rel], { cwd: REPO_ROOT }).status === 0;

/** The files and directories the package's turbo build task hashes outside the package, repo-relative. */
function turboRootInputs(): string[] {
  const config: unknown = JSON.parse(readFileSync(resolve(import.meta.dir, "../turbo.json"), "utf8"));
  const inputs: unknown =
    typeof config === "object" && config !== null && "tasks" in config && typeof config.tasks === "object" && config.tasks !== null && "build" in config.tasks
      ? config.tasks.build
      : undefined;
  const list: unknown = typeof inputs === "object" && inputs !== null && "inputs" in inputs ? inputs.inputs : undefined;
  if (!Array.isArray(list)) return [];
  const prefix = "$TURBO_ROOT$/";
  return list.flatMap((entry: unknown) => (typeof entry === "string" && entry.startsWith(prefix) ? [entry.slice(prefix.length).replace(/\/\*\*$/, "")] : []));
}

/**
 * A repo root that holds exactly what the content build declares as its sources, as links to the real
 * checkout. Whatever the build reads beyond {@link DOCS_SITE_SOURCES} and {@link CONTENT_SOURCES} is absent
 * here, on every machine, whether or not the real checkout has a generated `metrics.json`.
 */
function declaredSourcesRoot(fixtureCache?: Readonly<Record<string, unknown>>): string {
  const root = mkdtempSync(join(tmpdir(), "docs-mcp-clean-checkout-"));
  if (fixtureCache !== undefined) {
    // A real file in place of the link: the test decides what the tracked snapshot holds.
    const target = join(root, DOCS_SITE_SOURCES.testCount);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(fixtureCache));
  }
  const link = (rel: string): void => {
    const target = join(root, rel);
    if (existsSync(target)) return;
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(REPO_ROOT, rel), target);
  };
  for (const rel of Object.values(CONTENT_SOURCES)) link(rel);
  // Directories first, so a file inside one is not linked twice.
  link("apps/docs/src/agent-docs");
  for (const rel of Object.values(DOCS_SITE_SOURCES)) if (!rel.startsWith("apps/docs/src/agent-docs/")) link(rel);
  return root;
}

let root: string;
let bundle: ContentBundle;

beforeAll(async () => {
  root = declaredSourcesRoot();
  const collected = await collectContent(root, "0.0.0-test");
  if ("_tag" in collected) throw new Error(`the content build failed without ${IGNORED_METRICS}: ${collected.message}`);
  bundle = collected;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the content build takes no gitignored input", () => {
  test("it runs with metrics.json absent and leaves no raw {metrics.*} expression", () => {
    expect(existsSync(join(root, IGNORED_METRICS))).toBe(false);
    expect(bundle.docs.length).toBeGreaterThan(50);
    expect(bundle.docs.filter((d) => /\{metrics\.\w+/.test(d.body)).map((d) => d.path)).toEqual([]);
  });

  test("numbers come from the tracked data files", () => {
    const metrics = loadSiteMetrics(REPO_ROOT);
    if ("_tag" in metrics) throw new Error(metrics.message);
    const { phases, strategies, tests, packagesTotal, providers } = metrics.values;
    for (const value of [phases, strategies, tests, packagesTotal, providers]) expect(value).toBeGreaterThan(0);
    const body = (path: string): string => bundle.docs.find((d) => d.path === path)?.body ?? "";
    expect(body("index")).toContain(`Each of the ${phases} [lifecycle phases]`);
    expect(body("guides/faq")).toContain(`**${strategies} reasoning strategies**`);
    expect(body("guides/faq")).toContain(`**${(tests ?? 0).toLocaleString("en-US")}+ tests`);
  });

  test("a metrics.json in the checkout changes nothing: the build does not read it", async () => {
    const decoy = join(root, IGNORED_METRICS);
    writeFileSync(decoy, JSON.stringify({ phases: 987654, strategies: 987654, tests: 987654, testFiles: 987654, grandTotal: 987654, packagesTotal: 987654, providers: 987654 }));
    try {
      const again = await collectContent(root, "0.0.0-test");
      if ("_tag" in again) throw new Error(again.message);
      expect(JSON.stringify(again)).toBe(JSON.stringify(bundle));
    } finally {
      rmSync(decoy, { force: true });
    }
  });

  test("every declared source and every turbo build input is tracked by git", () => {
    const declared = [...Object.values(DOCS_SITE_SOURCES), ...Object.values(CONTENT_SOURCES)];
    const inputs = turboRootInputs();
    expect(inputs.length).toBeGreaterThan(5);
    for (const rel of [...declared, ...inputs]) {
      expect({ rel, exists: existsSync(join(REPO_ROOT, rel)) }).toEqual({ rel, exists: true });
      expect({ rel, ignored: isGitIgnored(rel) }).toEqual({ rel, ignored: false });
    }
    // Each source file the build declares is hashed by turbo, so a change to one rebuilds the bundle.
    for (const rel of declared) expect({ rel, hashed: inputs.some((input) => rel === input || rel.startsWith(`${input}/`)) }).toEqual({ rel, hashed: true });
    expect(isGitIgnored(IGNORED_METRICS)).toBe(true);
  });
});

describe("testFiles and grandTotal come from the tracked snapshot when it carries them", () => {
  /**
   * The fallback text as a `{metrics.<key>}` expression leaves it. A `${metrics.<key>}` inside a template
   * literal attribute (the docs home's lifecycle card) is not counted: the docs site's conversion leaves
   * that one in place whatever the values are, so it says nothing about which keys the snapshot carries.
   */
  const FALLBACK = new RegExp(`(?<!\\$)${UNRESOLVED_METRIC.replace(/[()]/g, "\\$&")}`, "g");

  /** Build over a fixture snapshot; report where the fallback text stands and each page's body. */
  const buildWith = async (cache: Readonly<Record<string, unknown>>): Promise<{ fallbacks: Record<string, number>; body: (path: string) => string }> => {
    const fixtureRoot = declaredSourcesRoot(cache);
    try {
      expect(existsSync(join(fixtureRoot, IGNORED_METRICS))).toBe(false);
      const built = await collectContent(fixtureRoot, "0.0.0-test");
      if ("_tag" in built) throw new Error(built.message);
      const fallbacks: Record<string, number> = {};
      for (const doc of built.docs) {
        const count = doc.body.match(FALLBACK)?.length ?? 0;
        if (count > 0) fallbacks[doc.path] = count;
      }
      return { fallbacks, body: (path) => built.docs.find((d) => d.path === path)?.body ?? "" };
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  };

  test("with both keys the bundle has no fallback text and shows the snapshot's numbers", async () => {
    const { fallbacks, body } = await buildWith({ tests: 20700, testFiles: 1357, grandTotal: 4646 });
    expect(fallbacks).toEqual({});
    expect(body("guides/faq")).toContain("**20,700+ tests across 1357 files**");
    expect(body("guides/faq")).toContain("**1357** test files");
    expect(body("index")).toContain("4646");
  });

  test("without them the fallback text stands in, and only where a page uses those two keys", async () => {
    const { fallbacks, body } = await buildWith({ tests: 20700 });
    expect(fallbacks).toEqual({ "guides/faq": 2, "guides/whats-new/v0-5-to-v0-10": 1, index: 1 });
    expect(body("guides/faq")).toContain(`**20,700+ tests across ${UNRESOLVED_METRIC} files**`);
    expect(body("index")).not.toContain("4646");
  });

  test("a non-numeric value is treated as absent", async () => {
    const { fallbacks } = await buildWith({ tests: 20700, testFiles: "1357", grandTotal: null });
    expect(fallbacks).toEqual({ "guides/faq": 2, "guides/whats-new/v0-5-to-v0-10": 1, index: 1 });
  });
});

describe("a metric with no tracked source", () => {
  test("is written as UNRESOLVED_METRIC, outside code fences only", () => {
    const src = ["Runs {metrics.testFiles} files and {metrics.tests.toLocaleString()}+ tests.", "```mdx", "{metrics.testFiles}", "```", "After {metrics.grandTotal}."].join("\n");
    expect(fillUnresolvedMetrics(src)).toBe(
      [`Runs ${UNRESOLVED_METRIC} files and ${UNRESOLVED_METRIC}+ tests.`, "```mdx", "{metrics.testFiles}", "```", `After ${UNRESOLVED_METRIC}.`].join("\n"),
    );
  });

  test("an unreadable tracked data file is a CollectError, not a crash", () => {
    const missing = loadSiteMetrics(resolve(REPO_ROOT, "packages/docs-mcp/tests"));
    expect("_tag" in missing && missing.message).toContain("framework-facts.json is missing or is not a JSON object");
  });
});
