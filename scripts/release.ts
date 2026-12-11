#!/usr/bin/env bun
/**
 * Lockstep release. One explicit version, all public packages, fail-fast.
 *
 * Usage:
 *   bun scripts/release.ts 0.11.0              stamp + build + publish (topo order)
 *   bun scripts/release.ts 0.11.0 --dry-run    print plan, mutate nothing
 *
 * Guarantees:
 *  - Drift is structurally impossible: one `version` var stamps every package.
 *  - All pre-flight checks run BEFORE any mutation. Fail-fast = abort early,
 *    nothing touched.
 *  - Publish is dependency-ordered (topological). On first publish failure the
 *    run aborts immediately and prints what succeeded + the exact resume
 *    command. (npm has no rollback; idempotent skip-already-published is the
 *    correct resume substitute for an atomic registry.)
 *  - Idempotent resume: even when every public package is already on npm at
 *    `<version>`, local manifests (`packages/*`, `apps/*`, root `package.json`,
 *    `VERSION`) are still stamped and `CHANGELOG.md` / `.changeset/*.md` are
 *    synced without duplicating an existing `## [<version>]` section or
 *    re-publishing already-published packages.
 */
import { Glob, $ } from "bun";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/** Discovered workspace package manifest. */
export interface ReleasePkg {
  readonly dir: string;
  readonly file: string;
  readonly name: string;
  readonly json: Record<string, unknown>;
}

/** Options controlling a lockstep release run. */
export interface ReleaseOptions {
  readonly version: string;
  readonly dryRun?: boolean;
  readonly noPublish?: boolean;
  readonly cwd?: string;
}

/** Injectable side-effect boundaries for testing without hitting npm or running turbo. */
export interface ReleaseDeps {
  readonly isPublishedOnNpm: (name: string, version: string) => Promise<boolean>;
  readonly checkNpmAuth: () => Promise<boolean>;
  readonly resyncLockfile: (rootDir: string) => Promise<boolean>;
  readonly runBuild: (rootDir: string) => Promise<boolean>;
  readonly publishPackage: (
    pkg: ReleasePkg,
    rootDir: string,
  ) => Promise<{ readonly ok: boolean; readonly exitCode: number }>;
  readonly today: () => string;
  readonly log: (msg: string) => void;
  readonly warn: (msg: string) => void;
}

/** Structured summary returned by {@link runRelease}. */
export interface ReleaseResult {
  readonly version: string;
  readonly dryRun: boolean;
  readonly noPublish: boolean;
  readonly stampedCount: number;
  readonly alreadyPublished: readonly string[];
  readonly published: readonly string[];
  readonly changelogUpdated: boolean;
  readonly consumedChangesets: number;
}

/** Typed failure raised by {@link runRelease} when a pre-flight or release step aborts. */
export class ReleaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseError";
  }
}

const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?(\+[0-9A-Za-z.]+)?$/;
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const SCAFFOLD_PKG_DIR = "packages/create-reactive-agent";

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Returns true if `changelog` already contains a heading for exact `version`
 * (`## [<version>]` or `## <version>`), matching `scripts/release-notes.ts`.
 */
export function hasChangelogSection(changelog: string, version: string): boolean {
  return new RegExp(`^## \\[?${escapeRe(version)}\\]?(?:[^\\S\\n]|$)`, "m").test(changelog);
}

function defaultDeps(): ReleaseDeps {
  return {
    isPublishedOnNpm: async (name, version) => {
      const seen = await $`npm view ${name}@${version} version`.quiet().nothrow();
      return seen.exitCode === 0;
    },
    checkNpmAuth: async () => {
      const who = await $`npm whoami`.quiet().nothrow();
      return who.exitCode === 0;
    },
    resyncLockfile: async (rootDir) => {
      const install = await $`bun install`.cwd(rootDir).nothrow();
      if (install.exitCode !== 0) return false;
      await $`git add bun.lock`.cwd(rootDir).nothrow();
      return true;
    },
    runBuild: async (rootDir) => {
      const build = await $`bun run build`.cwd(rootDir).nothrow();
      return build.exitCode === 0;
    },
    publishPackage: async (pkg, rootDir) => {
      const res = await $`npm publish --access public`.cwd(join(rootDir, pkg.dir)).nothrow();
      return { ok: res.exitCode === 0, exitCode: res.exitCode };
    },
    today: () => new Date().toISOString().slice(0, 10),
    log: (msg) => console.log(msg),
    warn: (msg) => console.warn(msg),
  };
}

function pinInternalDeps(
  json: Record<string, unknown>,
  internalNames: ReadonlySet<string>,
  version: string,
): number {
  let n = 0;
  for (const field of DEP_FIELDS) {
    const deps = json[field];
    if (!deps || typeof deps !== "object") continue;
    for (const [name, range] of Object.entries(deps as Record<string, string>)) {
      if (typeof range !== "string" || !internalNames.has(name)) continue;
      if (range.startsWith("workspace:") || SEMVER.test(range)) {
        (deps as Record<string, string>)[name] = version;
        n++;
      }
    }
  }
  return n;
}

/**
 * Execute a lockstep release (or dry-run / idempotent resume) against `options.cwd`.
 */
export async function runRelease(
  options: ReleaseOptions,
  overrides?: Partial<ReleaseDeps>,
): Promise<ReleaseResult> {
  const deps: ReleaseDeps = { ...defaultDeps(), ...overrides };
  const rootDir = resolve(options.cwd ?? process.cwd());
  const dryRun = options.dryRun ?? false;
  const noPublish = options.noPublish ?? false;
  const { version } = options;

  // ── Pre-flight (no mutation past this block) ─────────────────────────────────

  if (!version) {
    throw new ReleaseError("pass an explicit semver, e.g. `bun scripts/release.ts 0.11.0`");
  }
  if (!SEMVER.test(version)) {
    throw new ReleaseError(`'${version}' is not valid semver`);
  }

  const root = JSON.parse(await Bun.file(join(rootDir, "package.json")).text()) as Record<
    string,
    unknown
  >;

  const pkgFiles = [
    ...[...new Glob("packages/*/package.json").scanSync({ cwd: rootDir })].sort(),
    ...[...new Glob("apps/*/package.json").scanSync({ cwd: rootDir })].sort(),
  ];

  // Private packages (benchmarks, judge-server) are never published, but their
  // version is still stamped in lockstep — check-version-sync.sh requires every
  // packages/*/package.json to match VERSION byte-for-byte, with no exemption
  // for private ones (found 2026-09-05: benchmarks/judge-server left at 0.15.0
  // while VERSION read 0.16.0). They're tracked separately from `targets` so
  // they're stamped but never enter the publish topo-sort or publish loop.
  const targets: ReleasePkg[] = [];
  const privateTargets: ReleasePkg[] = [];
  for (const file of pkgFiles) {
    const json = JSON.parse(await Bun.file(join(rootDir, file)).text()) as Record<string, unknown>;
    const pkg: ReleasePkg = {
      dir: file.replace(/\/package\.json$/, ""),
      file,
      name: json.name as string,
      json,
    };
    if (json.private === true) {
      privateTargets.push(pkg);
      continue;
    }
    targets.push(pkg);
  }
  if (targets.length === 0) throw new ReleaseError("no public packages discovered");

  // ── Scaffold template-version guard (drift = release error) ──────────────────
  // create-reactive-agent's templates pin `^<own package.json version>` for
  // `reactive-agents` (src/lib/own-version.ts). Two drift modes would silently
  // scaffold projects that cannot compile the template APIs, so both abort the
  // release:
  //  1. a hardcoded `"reactive-agents": "<literal>"` reintroduced into template
  //     source (the pre-W0.1 `^0.14.0` fallback failure mode);
  //  2. the scaffold package missing from the stamp set - its version would stay
  //     stale while the framework moved.
  // The post-stamp check below (real releases only; --dry-run mutates nothing)
  // re-reads the stamped package.json from disk as the final tripwire.
  {
    const stamped = [...targets, ...privateTargets].some((t) => t.name === "create-reactive-agent");
    if (!stamped) {
      throw new ReleaseError(
        `${SCAFFOLD_PKG_DIR}/package.json was not discovered as a release target - scaffold templates would keep pinning a stale reactive-agents version`,
      );
    }
    const templatesDir = join(rootDir, SCAFFOLD_PKG_DIR, "src/templates");
    if (existsSync(templatesDir)) {
      const templateFiles = [...new Glob("*.ts").scanSync({ cwd: templatesDir })]
        .sort()
        .map((f) => `${SCAFFOLD_PKG_DIR}/src/templates/${f}`);
      for (const f of templateFiles) {
        const src = await Bun.file(join(rootDir, f)).text();
        if (/"reactive-agents":\s*["']/.test(src)) {
          throw new ReleaseError(
            `hardcoded reactive-agents version literal in ${f} - templates must derive the pin from create-reactive-agent's own stamped package.json (see src/lib/own-version.ts)`,
          );
        }
      }
    }
  }

  const names = new Set(targets.map((t) => t.name));

  // ── Topological sort over internal dependency edges ──────────────────────────

  const edges = new Map<string, Set<string>>(); // name -> internal deps it needs first
  const indeg = new Map<string, number>();
  for (const t of targets) {
    edges.set(t.name, new Set());
    indeg.set(t.name, 0);
  }
  for (const t of targets) {
    for (const field of DEP_FIELDS) {
      const depsMap = t.json[field] as Record<string, string> | undefined;
      if (!depsMap) continue;
      for (const dep of Object.keys(depsMap)) {
        if (names.has(dep) && dep !== t.name) edges.get(t.name)!.add(dep);
      }
    }
  }
  for (const t of targets) indeg.set(t.name, edges.get(t.name)!.size);

  const byName = new Map(targets.map((t) => [t.name, t] as const));
  const dependents = new Map<string, string[]>();
  for (const t of targets) dependents.set(t.name, []);
  for (const t of targets) {
    for (const dep of edges.get(t.name)!) dependents.get(dep)!.push(t.name);
  }

  const queue = targets.filter((t) => indeg.get(t.name) === 0).map((t) => t.name);
  const order: string[] = [];
  while (queue.length) {
    const n = queue.shift()!;
    order.push(n);
    for (const child of dependents.get(n)!) {
      indeg.set(child, indeg.get(child)! - 1);
      if (indeg.get(child) === 0) queue.push(child);
    }
  }
  if (order.length !== targets.length) {
    const cyclic = targets.map((t) => t.name).filter((n) => !order.includes(n));
    throw new ReleaseError(
      `dependency cycle among internal packages, cannot order publish: ${cyclic.join(", ")}`,
    );
  }
  const ordered = order.map((n) => byName.get(n)!);

  // ── Classify: already-published vs needs-publish ─────────────────────────────

  deps.log(`lockstep release → ${version}  (${targets.length} public packages)`);

  const alreadyPublished: string[] = [];
  const needsPublish: ReleasePkg[] = [];
  for (const t of ordered) {
    if (await deps.isPublishedOnNpm(t.name, version)) {
      alreadyPublished.push(t.name);
      deps.log(`  satisfied  ${t.name}@${version} (already on npm)`);
    } else {
      needsPublish.push(t);
      deps.log(`  publish    ${t.name}  ${String(t.json.version)} → ${version}`);
    }
  }

  // npm auth must be valid before we touch anything whenever we intend to publish.
  // Skip when --dry-run, --no-publish, or all packages are already on npm: those
  // modes do not push to the registry, so dry-run and post-publish resume work
  // without requiring live publish auth.
  if (!dryRun && !noPublish && needsPublish.length > 0) {
    if (!(await deps.checkNpmAuth())) {
      throw new ReleaseError(
        "not logged in to npm (`npm whoami` failed). Run `npm login` first.",
      );
    }
  }

  // ── Collect changelog notes (read-only here; consumed after dry-run guard) ───
  // Option 3: aggregate pending .changeset/*.md ourselves. Keeps curated per-PR
  // notes (changesets' one real value) without its version machinery.

  const changelogPath = join(rootDir, "CHANGELOG.md");
  const prevLog = (await Bun.file(changelogPath).exists())
    ? await Bun.file(changelogPath).text()
    : "";
  const alreadyInChangelog = hasChangelogSection(prevLog, version);

  // `.changeset` is a hidden dir — scan inside it so dot-dir traversal isn't skipped.
  const changesetDir = join(rootDir, ".changeset");
  const csFiles = existsSync(changesetDir)
    ? [...new Glob("*.md").scanSync({ cwd: changesetDir })]
        .filter((f) => !/^README\.md$/i.test(f))
        .sort()
        .map((f) => `.changeset/${f}`)
    : [];
  const notes: string[] = [];
  for (const f of csFiles) {
    const body = (await Bun.file(join(rootDir, f)).text())
      .replace(/^---[\s\S]*?---\s*/, "") // strip changeset frontmatter (pkg+bump)
      .trim();
    if (body) notes.push(body);
  }
  if (!alreadyInChangelog && notes.length === 0) {
    deps.warn(
      `warning: no changeset notes found — CHANGELOG.md gets a bare '## [${version}]' (allowed: manual/hotfix release)`,
    );
  }

  if (dryRun) {
    if (alreadyInChangelog) {
      deps.log(`\ndry-run: CHANGELOG.md already has ## [${version}] (would keep as-is),`);
    } else {
      deps.log(`\ndry-run: would aggregate ${notes.length} changeset note(s) → root CHANGELOG.md,`);
    }
    if (needsPublish.length === 0) {
      deps.log(
        `         stamp ${targets.length} public + ${privateTargets.length} private packages + root → ${version}, skip publish (all ${targets.length} packages already on npm).`,
      );
    } else {
      deps.log(
        `         stamp ${targets.length} packages, build, then publish ${needsPublish.length} in this order:`,
      );
      needsPublish.forEach((t, i) => deps.log(`  ${i + 1}. ${t.name}`));
    }
    return {
      version,
      dryRun: true,
      noPublish,
      stampedCount: 0,
      alreadyPublished,
      published: [],
      changelogUpdated: false,
      consumedChangesets: 0,
    };
  }

  // ── Aggregate root CHANGELOG.md, then consume the changeset files ────────────

  let changelogUpdated = false;
  let consumedChangesets = 0;
  if (alreadyInChangelog) {
    if (csFiles.length > 0) {
      deps.warn(
        `changelog: ## [${version}] already present — keeping existing section and leaving ${csFiles.length} changeset file(s) untouched`,
      );
    } else {
      deps.log(
        `changelog: ## [${version}] already present — keeping existing section (0 changeset file(s) remaining)`,
      );
    }
  } else {
    // Header format matches the existing CHANGELOG: `## [<version>] — <date>`.
    // Keeps the whole file uniform so the backfill + GitHub-release regexes
    // (which anchor on `## \[?<version>\]?`) match every entry, legacy and new.
    const header = `## [${version}] — ${deps.today()}`;
    const entry =
      `${header}\n\n` +
      (notes.length ? notes.join("\n\n") + "\n\n" : "_No notable changes._\n\n");
    await Bun.write(changelogPath, entry + prevLog);
    for (const f of csFiles) await Bun.file(join(rootDir, f)).unlink();
    changelogUpdated = true;
    consumedChangesets = csFiles.length;
    deps.log(
      `changelog: wrote ${header} (${notes.length} note(s)), consumed ${csFiles.length} changeset file(s)`,
    );
  }

  // ── Mutate: stamp every package + root to the single version ─────────────────

  // Rewrite internal dep ranges → the exact lockstep version. Covers both
  // `workspace:*` (bun-native) and exact pins (`0.16.0`) — exact pins are this
  // repo's convention (see AGENTS.md), and leaving them stale breaks turbo's
  // version-sensitive workspace graph: every ^build edge collapses, so DTS
  // builds race their deps' dist emission (v0.17.0: judgment DTS read
  // llm-provider/dist before index.d.ts existed → TS7016 cascade), and the
  // published metadata is incoherent (foo@0.17.0 depending on bar@0.16.0).
  // Non-exact ranges (^, ~, >=, URLs) are left untouched.
  const allTargets = [...targets, ...privateTargets];
  const internalNames = new Set(allTargets.map((t) => t.name));

  let pinned = 0;
  for (const t of allTargets) {
    t.json.version = version;
    pinned += pinInternalDeps(t.json, internalNames, version);
    await Bun.write(join(rootDir, t.file), JSON.stringify(t.json, null, 2) + "\n");
  }
  root.version = version;
  await Bun.write(join(rootDir, "package.json"), JSON.stringify(root, null, 2) + "\n");
  // Single committed source-of-truth for the published version. publish.yml
  // syncs this back to main so `cat VERSION` always matches npm @latest
  // (repo package.json stays unbumped by the tag-driven flow).
  await Bun.write(join(rootDir, "VERSION"), version + "\n");
  deps.log(
    `stamped ${targets.length} packages + ${privateTargets.length} private + root → ${version} (pinned ${pinned} internal dep(s))`,
  );

  // Tripwire for drift mode 2 (see scaffold template-version guard above): the
  // templates read this file at build time, so a stamp that missed it - or a
  // version literal back in the template source - ships a lying scaffold.
  {
    const stamped = JSON.parse(
      await Bun.file(join(rootDir, SCAFFOLD_PKG_DIR, "package.json")).text(),
    ) as {
      name?: unknown;
      version?: unknown;
    };
    if (stamped.name !== "create-reactive-agent") {
      throw new ReleaseError(
        `${SCAFFOLD_PKG_DIR}/package.json reads name '${String(stamped.name)}' - expected 'create-reactive-agent'`,
      );
    }
    if (stamped.version !== version) {
      throw new ReleaseError(
        `scaffold template drift: ${SCAFFOLD_PKG_DIR}/package.json stamped '${String(stamped.version)}', expected '${version}' - ` +
          `scaffolded projects would pin ^${String(stamped.version)} while the release is ${version}`,
      );
    }
  }

  // ── Resync the lockfile after stamping (GH #235) ─────────────────────────────
  // Stamping rewrites workspace:* / exact ranges to the literal version, leaving
  // bun.lock stale against package.json. Regenerate it here so the release commit
  // ships a consistent lock and frozen-lockfile CI stays green.
  if (!(await deps.resyncLockfile(rootDir))) {
    throw new ReleaseError("bun install failed after stamping versions — aborting before publish");
  }

  // ── Build once (turbo cache) when publishing or rehearsing (--no-publish) ────
  if (needsPublish.length > 0 || noPublish) {
    if (!(await deps.runBuild(rootDir))) {
      throw new ReleaseError("build failed — aborting before publish, nothing released");
    }
  }

  if (noPublish) {
    deps.log(
      `\n--no-publish: stopped before publish. ${needsPublish.length} package(s) would publish in topo order.`,
    );
    deps.log(
      `Working tree is mutated (versions + CHANGELOG + consumed changesets). Revert with: git restore . && git clean -fd`,
    );
    return {
      version,
      dryRun: false,
      noPublish: true,
      stampedCount: allTargets.length,
      alreadyPublished,
      published: [],
      changelogUpdated,
      consumedChangesets,
    };
  }

  if (needsPublish.length === 0) {
    deps.log(
      `\nall ${targets.length} packages already on npm at ${version} — local manifests & CHANGELOG synced (0 published)`,
    );
    return {
      version,
      dryRun: false,
      noPublish: false,
      stampedCount: allTargets.length,
      alreadyPublished,
      published: [],
      changelogUpdated,
      consumedChangesets,
    };
  }

  // ── Publish in dependency order, fail-fast ───────────────────────────────────
  // `npm publish` (not `bun publish`): npm's setup-node/$HOME/.npmrc auth is
  // proven in CI (`npm whoami` succeeds there), whereas `bun publish` could not
  // resolve auth from the Bun-shell subprocess in CI despite 4 attempts. Safe
  // because workspace:* deps were already pinned to ${version} above, so npm
  // (which does not understand the workspace protocol) sees concrete ranges.

  const done: string[] = [];
  for (let i = 0; i < needsPublish.length; i++) {
    const t = needsPublish[i]!;
    const res = await deps.publishPackage(t, rootDir);
    if (!res.ok) {
      const remaining = needsPublish.slice(i).map((p) => p.name);
      console.error(`\nFAILED publishing ${t.name}@${version} (exit ${res.exitCode})`);
      console.error(`published OK: ${done.length ? done.join(", ") : "(none)"}`);
      console.error(`not published: ${remaining.join(", ")}`);
      console.error(`\nFix the cause, then re-run the SAME command to resume:`);
      console.error(`  bun scripts/release.ts ${version}`);
      console.error(`(already-published packages are skipped automatically.)`);
      throw new ReleaseError(`FAILED publishing ${t.name}@${version} (exit ${res.exitCode})`);
    }
    done.push(t.name);
    deps.log(`published ${t.name}@${version}  (${i + 1}/${needsPublish.length})`);
  }

  deps.log(`\nreleased ${version} — ${done.length} packages published`);
  return {
    version,
    dryRun: false,
    noPublish: false,
    stampedCount: allTargets.length,
    alreadyPublished,
    published: done,
    changelogUpdated,
    consumedChangesets,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  // --no-publish: do the full mutating release (changelog, stamp, build) but stop
  // before the publish loop. Lets a release be confirmed end-to-end without
  // touching npm; revert with `git restore`.
  const noPublish = args.includes("--no-publish");
  const version = args.find((a) => !a.startsWith("-")) ?? "";

  try {
    await runRelease({ version, dryRun, noPublish });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`error: ${msg}`);
    process.exit(1);
  }
}
