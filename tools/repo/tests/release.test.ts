// Run: bun run repo test tools/repo/tests/release.test.ts
/**
 * scripts/release.ts: lockstep release and idempotent resume when packages are
 * already published on npm (v0.21.0 resume bug: an early exit when every
 * package was already on npm skipped stamping package.json and aggregating
 * CHANGELOG.md / consuming .changeset/*.md, breaking check-version-sync on
 * main).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hasChangelogSection,
  runRelease,
  type ReleaseDeps,
} from "../../../scripts/release.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface FixtureOptions {
  readonly changelog?: string;
  readonly changesets?: Readonly<Record<string, string>>;
  readonly currentVersion?: string;
}

function makeFixtureRepo(opts: FixtureOptions = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ra-release-test-"));
  tempDirs.push(root);
  const v = opts.currentVersion ?? "0.20.1";

  const writeJson = (rel: string, data: Record<string, unknown>) => {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, JSON.stringify(data, null, 2) + "\n");
  };

  writeJson("package.json", {
    name: "reactive-agents",
    version: v,
    private: true,
  });
  writeFileSync(join(root, "VERSION"), `${v}\n`);
  writeFileSync(
    join(root, "CHANGELOG.md"),
    opts.changelog ?? "## [0.20.1] — 2026-12-05\n\nPrevious release note.\n",
  );

  // Changesets
  mkdirSync(join(root, ".changeset"), { recursive: true });
  writeFileSync(join(root, ".changeset", "README.md"), "# Changesets\n");
  const changesets = opts.changesets ?? {
    "feat-alpha.md": "---\n\"@reactive-agents/core\": minor\n---\n\nAdded alpha feature.\n",
    "fix-beta.md": "---\n\"@reactive-agents/runtime\": patch\n---\n\nFixed beta bug.\n",
  };
  for (const [name, content] of Object.entries(changesets)) {
    writeFileSync(join(root, ".changeset", name), content);
  }

  // Public packages
  writeJson("packages/core/package.json", {
    name: "@reactive-agents/core",
    version: v,
  });
  writeJson("packages/runtime/package.json", {
    name: "@reactive-agents/runtime",
    version: v,
    dependencies: {
      "@reactive-agents/core": v,
      effect: "^3.10.0",
    },
  });
  writeJson("packages/create-reactive-agent/package.json", {
    name: "create-reactive-agent",
    version: v,
  });
  mkdirSync(join(root, "packages/create-reactive-agent/src/templates"), { recursive: true });
  writeFileSync(
    join(root, "packages/create-reactive-agent/src/templates/shared.ts"),
    'export const deps = (ownVersion: string) => ({ "reactive-agents": `^${ownVersion}` });\n',
  );

  // Private package (must still be stamped in lockstep for check-version-sync)
  writeJson("packages/benchmarks/package.json", {
    name: "@reactive-agents/benchmarks",
    version: v,
    private: true,
    dependencies: {
      "@reactive-agents/core": v,
    },
  });

  // Public apps
  writeJson("apps/cli/package.json", {
    name: "@reactive-agents/cli",
    version: v,
    dependencies: {
      "@reactive-agents/runtime": v,
      "create-reactive-agent": v,
    },
  });
  writeJson("apps/cortex/package.json", {
    name: "@reactive-agents/cortex",
    version: v,
    dependencies: {
      "@reactive-agents/core": "workspace:*",
    },
  });

  // Private app
  writeJson("apps/docs/package.json", {
    name: "@reactive-agents/docs",
    version: "0.1.0",
    private: true,
  });

  return root;
}

function readJson(root: string, rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, rel), "utf8")) as Record<string, unknown>;
}

function makeDeps(publishedNames: ReadonlySet<string>) {
  const calls = {
    authChecked: 0,
    installs: 0,
    builds: 0,
    published: [] as string[],
    logs: [] as string[],
    warnings: [] as string[],
  };
  const deps: ReleaseDeps = {
    isPublishedOnNpm: async (name) => publishedNames.has(name),
    checkNpmAuth: async () => {
      calls.authChecked++;
      return true;
    },
    resyncLockfile: async () => {
      calls.installs++;
      return true;
    },
    runBuild: async () => {
      calls.builds++;
      return true;
    },
    publishPackage: async (pkg) => {
      calls.published.push(pkg.name);
      return { ok: true, exitCode: 0 };
    },
    today: () => "2026-12-11",
    log: (msg) => calls.logs.push(msg),
    warn: (msg) => calls.warnings.push(msg),
  };
  return { deps, calls };
}

const ALL_PUBLIC = new Set([
  "@reactive-agents/core",
  "@reactive-agents/runtime",
  "create-reactive-agent",
  "@reactive-agents/cli",
  "@reactive-agents/cortex",
]);

describe("hasChangelogSection", () => {
  test("matches bracketed and unbracketed exact version headings", () => {
    expect(hasChangelogSection("## [0.21.0] — 2026-12-11\n\nnote\n", "0.21.0")).toBe(true);
    expect(hasChangelogSection("## [0.21.0]\n\nnote\n", "0.21.0")).toBe(true);
    expect(hasChangelogSection("## 0.21.0 — 2026-12-11\n\nnote\n", "0.21.0")).toBe(true);
    expect(hasChangelogSection("## 0.21.0\n", "0.21.0")).toBe(true);
  });

  test("rejects prerelease, prefix, and unescaped-dot lookalikes", () => {
    expect(hasChangelogSection("## [0.21.0-rc.1] — 2026-12-11\n", "0.21.0")).toBe(false);
    expect(hasChangelogSection("## [0.21.01] — 2026-12-11\n", "0.21.0")).toBe(false);
    expect(hasChangelogSection("## [0a21b0] — 2026-12-11\n", "0.21.0")).toBe(false);
    expect(hasChangelogSection("## [0.20.1] — 2026-12-05\n", "0.21.0")).toBe(false);
  });
});

describe("runRelease — idempotent resume when all packages are already on npm", () => {
  test("stamps manifests, aggregates CHANGELOG, consumes changesets, and skips npm publish", async () => {
    const root = makeFixtureRepo();
    const { deps, calls } = makeDeps(ALL_PUBLIC);

    const result = await runRelease(
      { version: "0.21.0", dryRun: false, noPublish: false, cwd: root },
      deps,
    );

    // Every package.json that release.ts normally stamps is bumped to 0.21.0.
    expect(readJson(root, "package.json").version).toBe("0.21.0");
    expect(readJson(root, "packages/core/package.json").version).toBe("0.21.0");
    expect(readJson(root, "packages/runtime/package.json").version).toBe("0.21.0");
    expect(
      (readJson(root, "packages/runtime/package.json").dependencies as Record<string, string>)[
        "@reactive-agents/core"
      ],
    ).toBe("0.21.0");
    expect(readJson(root, "packages/create-reactive-agent/package.json").version).toBe("0.21.0");
    expect(readJson(root, "packages/benchmarks/package.json").version).toBe("0.21.0");
    expect(
      (readJson(root, "packages/benchmarks/package.json").dependencies as Record<string, string>)[
        "@reactive-agents/core"
      ],
    ).toBe("0.21.0");
    expect(readJson(root, "apps/cli/package.json").version).toBe("0.21.0");
    expect(
      (readJson(root, "apps/cli/package.json").dependencies as Record<string, string>)[
        "@reactive-agents/runtime"
      ],
    ).toBe("0.21.0");
    expect(readJson(root, "apps/cortex/package.json").version).toBe("0.21.0");
    expect(
      (readJson(root, "apps/cortex/package.json").dependencies as Record<string, string>)[
        "@reactive-agents/core"
      ],
    ).toBe("0.21.0");
    expect(readFileSync(join(root, "VERSION"), "utf8")).toBe("0.21.0\n");

    // CHANGELOG.md aggregated and .changeset/*.md consumed (README preserved).
    const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    expect(changelog).toStartWith("## [0.21.0] — 2026-12-11\n\n");
    expect(changelog).toContain("Added alpha feature.");
    expect(changelog).toContain("Fixed beta bug.");
    expect(changelog).toContain("## [0.20.1] — 2026-12-05");
    expect(existsSync(join(root, ".changeset/feat-alpha.md"))).toBe(false);
    expect(existsSync(join(root, ".changeset/fix-beta.md"))).toBe(false);
    expect(existsSync(join(root, ".changeset/README.md"))).toBe(true);

    // Zero npm publish calls (and no auth/build needed when nothing publishes).
    expect(calls.published).toEqual([]);
    expect(calls.authChecked).toBe(0);
    expect(calls.builds).toBe(0);
    expect(result.published).toEqual([]);
    expect(result.alreadyPublished).toHaveLength(ALL_PUBLIC.size);
    expect(result.changelogUpdated).toBe(true);
    expect(result.consumedChangesets).toBe(2);
  }, 15000);

  test("re-running after CHANGELOG + changesets are already synced does not duplicate ## [<version>]", async () => {
    const root = makeFixtureRepo();
    const { deps } = makeDeps(ALL_PUBLIC);

    // First resume run
    await runRelease(
      { version: "0.21.0", dryRun: false, noPublish: false, cwd: root },
      deps,
    );
    const changelogAfterFirst = readFileSync(join(root, "CHANGELOG.md"), "utf8");

    // Second resume run on the same already-synced workspace (zero remaining changesets)
    const { deps: deps2, calls: calls2 } = makeDeps(ALL_PUBLIC);
    const second = await runRelease(
      { version: "0.21.0", dryRun: false, noPublish: false, cwd: root },
      deps2,
    );

    const changelogAfterSecond = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    expect(changelogAfterSecond).toBe(changelogAfterFirst);
    expect(changelogAfterSecond.match(/^## \[0\.21\.0\]/gm)).toHaveLength(1);
    expect(existsSync(join(root, ".changeset/README.md"))).toBe(true);
    expect(calls2.published).toEqual([]);
    expect(second.changelogUpdated).toBe(false);
    expect(second.consumedChangesets).toBe(0);
  }, 15000);

  test("when ## [<version>] is already present, future changesets are preserved and heading is not duplicated", async () => {
    const existingChangelog =
      "## [0.21.0] — 2026-12-11\n\nAlready released.\n\n## [0.20.1] — 2026-12-05\n\nOld.\n";
    const root = makeFixtureRepo({
      changelog: existingChangelog,
      changesets: {
        "future-next.md": "---\n\"@reactive-agents/core\": minor\n---\n\nQueued for 0.22.0.\n",
      },
    });
    const { deps, calls } = makeDeps(ALL_PUBLIC);

    const result = await runRelease(
      { version: "0.21.0", dryRun: false, noPublish: false, cwd: root },
      deps,
    );

    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toBe(existingChangelog);
    expect(existsSync(join(root, ".changeset/future-next.md"))).toBe(true);
    expect(result.changelogUpdated).toBe(false);
    expect(result.consumedChangesets).toBe(0);
    expect(calls.published).toEqual([]);
  }, 15000);

  test("handles zero changesets cleanly when ## [<version>] is not yet in CHANGELOG.md", async () => {
    const root = makeFixtureRepo({ changesets: {} });
    const { deps, calls } = makeDeps(ALL_PUBLIC);

    const result = await runRelease(
      { version: "0.21.0", dryRun: false, noPublish: false, cwd: root },
      deps,
    );

    const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    expect(changelog).toStartWith("## [0.21.0] — 2026-12-11\n\n_No notable changes._\n\n## [0.20.1]");
    expect(readJson(root, "packages/core/package.json").version).toBe("0.21.0");
    expect(readFileSync(join(root, "VERSION"), "utf8")).toBe("0.21.0\n");
    expect(calls.published).toEqual([]);
    expect(result.changelogUpdated).toBe(true);
    expect(result.consumedChangesets).toBe(0);
  }, 15000);

  test("partial resume skips already-published packages and publishes only remaining in topo order", async () => {
    const root = makeFixtureRepo();
    const alreadyOnNpm = new Set(["@reactive-agents/core", "create-reactive-agent"]);
    const { deps, calls } = makeDeps(alreadyOnNpm);

    const result = await runRelease(
      { version: "0.21.0", dryRun: false, noPublish: false, cwd: root },
      deps,
    );

    expect(calls.authChecked).toBe(1);
    expect(calls.installs).toBe(1);
    expect(calls.builds).toBe(1);
    expect(calls.published).not.toContain("@reactive-agents/core");
    expect(calls.published).not.toContain("create-reactive-agent");
    expect(calls.published).toContain("@reactive-agents/runtime");
    expect(calls.published).toContain("@reactive-agents/cli");
    expect(calls.published).toContain("@reactive-agents/cortex");
    // runtime must publish before cli (dependency order)
    expect(calls.published.indexOf("@reactive-agents/runtime")).toBeLessThan(
      calls.published.indexOf("@reactive-agents/cli"),
    );
    expect(result.published).toEqual(calls.published);
  }, 15000);

  test("--dry-run with all packages already published mutates nothing", async () => {
    const root = makeFixtureRepo();
    const { deps, calls } = makeDeps(ALL_PUBLIC);

    const result = await runRelease(
      { version: "0.21.0", dryRun: true, noPublish: false, cwd: root },
      deps,
    );

    expect(readJson(root, "packages/core/package.json").version).toBe("0.20.1");
    expect(readFileSync(join(root, "VERSION"), "utf8")).toBe("0.20.1\n");
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).not.toContain("0.21.0");
    expect(existsSync(join(root, ".changeset/feat-alpha.md"))).toBe(true);
    expect(calls.installs).toBe(0);
    expect(calls.builds).toBe(0);
    expect(calls.published).toEqual([]);
    expect(result.dryRun).toBe(true);
  }, 15000);
});
