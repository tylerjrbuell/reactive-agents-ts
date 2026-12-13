#!/usr/bin/env bun
/**
 * Slim-install and optional-peer boundary gate (#310).
 *
 * Static mode (default — runs in `bun run repo check --all`, offline, <100ms):
 *   1. `packages/llm-provider/package.json` keeps provider SDKs (`@anthropic-ai/sdk`,
 *      `openai`, `@google/genai`, `ollama`) out of `dependencies` and `optionalDependencies`,
 *      and declares them as optional `peerDependencies` + `devDependencies`.
 *   2. `packages/observability/package.json` keeps all `@opentelemetry/*` packages out of
 *      `dependencies` and `optionalDependencies`, and declares them as optional
 *      `peerDependencies` + `devDependencies`.
 *   3. `packages/runtime/package.json` and `packages/reactive-agents/package.json` keep
 *      `@reactive-agents/observe`, `@opentelemetry/*`, and provider SDKs out of
 *      `dependencies` and `optionalDependencies`, and declare `@reactive-agents/observe`
 *      as an optional `peerDependency` + `devDependency`.
 *   4. No other non-`observe` public package under `packages/*` pulls `@opentelemetry/*`
 *      or provider SDKs in `dependencies` / `optionalDependencies`.
 *   5. No static value imports of provider SDKs in `packages/llm-provider/src/**` or
 *      `@opentelemetry/*` in `packages/observability/src/**`.
 *
 * Measure mode (`bun scripts/check-slim-install.ts --measure`):
 *   Packs local workspace tarballs, runs clean `npm install --no-audit --no-fund` for:
 *     - `reactive-agents` (default umbrella, no optional peers)
 *     - `@reactive-agents/runtime` (slim modular, no provider SDK)
 *     - `@reactive-agents/runtime` + `@anthropic-ai/sdk` (slim modular + 1 provider)
 *   Verifies zero `@opentelemetry/*` and zero unrequested provider SDKs are installed,
 *   and prints exact measured logical size, disk size (`du -sm`), and package counts.
 *
 * Usage:
 *   bun scripts/check-slim-install.ts [ROOT]
 *   bun scripts/check-slim-install.ts --measure
 */
import { execSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Heavy provider SDKs that must stay optional peer dependencies on `@reactive-agents/llm-provider`. */
export const PROVIDER_SDK_PACKAGES = [
  "@anthropic-ai/sdk",
  "openai",
  "@google/genai",
  "ollama",
] as const;

/** OpenTelemetry packages that must stay optional peer dependencies on `@reactive-agents/observability`. */
export const OTEL_OBSERVABILITY_PACKAGES = [
  "@opentelemetry/api",
  "@opentelemetry/exporter-metrics-otlp-http",
  "@opentelemetry/exporter-trace-otlp-http",
  "@opentelemetry/resources",
  "@opentelemetry/sdk-metrics",
  "@opentelemetry/sdk-trace-base",
] as const;

interface PackageJson {
  readonly name?: string;
  readonly private?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

const STATIC_VALUE_IMPORT_RE =
  /^import\s+(?!type\b)[^'"\n]*?from\s+['"]([^'"]+)['"]/gm;

function readPackageJson(filePath: string): PackageJson | null {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8")) as PackageJson;
}

function assertOptionalPeerSet(
  gaps: string[],
  relPath: string,
  pkg: PackageJson | null,
  expectedOptionalPeers: readonly string[],
): void {
  if (!pkg) {
    gaps.push(`${relPath}: missing package.json`);
    return;
  }
  for (const dep of expectedOptionalPeers) {
    if (pkg.dependencies?.[dep] !== undefined) {
      gaps.push(`${relPath}: "${dep}" must not be in dependencies (move to optional peerDependencies)`);
    }
    if (pkg.optionalDependencies?.[dep] !== undefined) {
      gaps.push(`${relPath}: "${dep}" must not be in optionalDependencies (npm installs optionalDependencies by default)`);
    }
    if (pkg.peerDependencies?.[dep] === undefined) {
      gaps.push(`${relPath}: "${dep}" missing from peerDependencies`);
    }
    if (pkg.peerDependenciesMeta?.[dep]?.optional !== true) {
      gaps.push(`${relPath}: "${dep}" must set peerDependenciesMeta["${dep}"].optional = true`);
    }
    if (pkg.devDependencies?.[dep] === undefined) {
      gaps.push(`${relPath}: "${dep}" missing from devDependencies (needed for workspace tests/typecheck)`);
    }
  }
}

function scanStaticValueImports(
  gaps: string[],
  root: string,
  srcRelDir: string,
  matchesForbidden: (spec: string) => boolean,
): void {
  const fullDir = join(root, srcRelDir);
  if (!existsSync(fullDir)) return;
  const files = readdirSync(fullDir, { recursive: true, encoding: "utf8" }).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".spec.ts"),
  );
  for (const rel of files) {
    const content = readFileSync(join(fullDir, rel), "utf8");
    for (const m of content.matchAll(STATIC_VALUE_IMPORT_RE)) {
      const spec = m[1]!;
      if (matchesForbidden(spec)) {
        gaps.push(`${srcRelDir}/${rel}: static value import of optional peer "${spec}" (use dynamic import() or import type)`);
      }
    }
  }
}

/**
 * Verify optional-peer and lazy-import invariants across workspace manifests and source files.
 *
 * @param root - Repository root directory
 * @returns List of human-readable violation strings (empty when healthy)
 */
export function checkSlimInstall(root: string): readonly string[] {
  const gaps: string[] = [];

  // 1. llm-provider: provider SDKs are optional peers + devDeps
  const llmPkg = readPackageJson(join(root, "packages/llm-provider/package.json"));
  assertOptionalPeerSet(gaps, "packages/llm-provider/package.json", llmPkg, PROVIDER_SDK_PACKAGES);

  // 2. observability: OTel packages are optional peers + devDeps
  const obsPkg = readPackageJson(join(root, "packages/observability/package.json"));
  assertOptionalPeerSet(gaps, "packages/observability/package.json", obsPkg, OTEL_OBSERVABILITY_PACKAGES);

  // 3. runtime + reactive-agents: @reactive-agents/observe is optional peer + devDep, no direct OTel/SDK deps
  for (const rel of ["packages/runtime/package.json", "packages/reactive-agents/package.json"]) {
    const pkg = readPackageJson(join(root, rel));
    assertOptionalPeerSet(gaps, rel, pkg, ["@reactive-agents/observe"]);
    if (pkg) {
      for (const section of ["dependencies", "optionalDependencies"] as const) {
        for (const dep of Object.keys(pkg[section] ?? {})) {
          if (dep.startsWith("@opentelemetry/") || (PROVIDER_SDK_PACKAGES as readonly string[]).includes(dep)) {
            gaps.push(`${rel}: "${dep}" must not appear in ${section}`);
          }
        }
      }
    }
  }

  // 4. No other non-observe public package under packages/* directly depends on OTel or provider SDKs
  const packagesDir = join(root, "packages");
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir)) {
      if (entry === "observe") continue;
      const rel = `packages/${entry}/package.json`;
      const pkg = readPackageJson(join(root, rel));
      if (!pkg || pkg.private === true) continue;
      for (const section of ["dependencies", "optionalDependencies"] as const) {
        for (const dep of Object.keys(pkg[section] ?? {})) {
          if (dep.startsWith("@opentelemetry/")) {
            gaps.push(`${rel}: public package must not list "${dep}" in ${section} (OTel lives in @reactive-agents/observe)`);
          }
          if ((PROVIDER_SDK_PACKAGES as readonly string[]).includes(dep)) {
            gaps.push(`${rel}: public package must not list "${dep}" in ${section} (provider SDKs are optional peers)`);
          }
        }
      }
    }
  }

  // 5. No static value imports of optional peers in llm-provider/src or observability/src
  scanStaticValueImports(
    gaps,
    root,
    "packages/llm-provider/src",
    (spec) => (PROVIDER_SDK_PACKAGES as readonly string[]).some((p) => spec === p || spec.startsWith(`${p}/`)),
  );
  scanStaticValueImports(
    gaps,
    root,
    "packages/observability/src",
    (spec) => spec.startsWith("@opentelemetry/"),
  );

  return [...new Set(gaps)].sort();
}

function dirBytes(dir: string): number {
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) total += dirBytes(full);
    else total += statSync(full).size;
  }
  return total;
}

interface MeasureResult {
  readonly label: string;
  readonly logicalMB: number;
  readonly diskMB: number;
  readonly packageCount: number;
  readonly hasOtel: boolean;
  readonly installedProviderSdks: readonly string[];
  readonly topContributors: ReadonlyArray<{ readonly name: string; readonly mb: number }>;
}

function measureCleanInstalls(root: string): readonly MeasureResult[] {
  const scratch = mkdtempSync(join(tmpdir(), "ra-slim-measure-"));
  const tgzDir = join(scratch, "tarballs");
  mkdirSync(tgzDir, { recursive: true });

  try {
    const pkgs: Array<{ name: string; version: string; dir: string }> = [];
    for (const base of ["packages", "apps"]) {
      const baseDir = join(root, base);
      if (!existsSync(baseDir)) continue;
      for (const entry of readdirSync(baseDir)) {
        const p = join(baseDir, entry, "package.json");
        if (!existsSync(p)) continue;
        const d = JSON.parse(readFileSync(p, "utf8")) as {
          name: string;
          version: string;
          private?: boolean;
        };
        if (d.private === true) continue;
        pkgs.push({ name: d.name, version: d.version, dir: join(baseDir, entry) });
      }
    }

    const vmap = new Map(pkgs.map((p) => [p.name, p.version]));
    const restores = new Map<string, string>();
    try {
      for (const p of pkgs) {
        const pj = join(p.dir, "package.json");
        const orig = readFileSync(pj, "utf8");
        const d = JSON.parse(orig) as Record<string, Record<string, string> | undefined>;
        let changed = false;
        for (const k of ["dependencies", "devDependencies", "peerDependencies"] as const) {
          const section = d[k];
          if (!section) continue;
          for (const [dep, ver] of Object.entries(section)) {
            if (ver === "workspace:*" && vmap.has(dep)) {
              section[dep] = vmap.get(dep)!;
              changed = true;
            }
          }
        }
        if (changed) {
          restores.set(pj, orig);
          writeFileSync(pj, JSON.stringify(d, null, 2) + "\n");
        }
      }
      for (const p of pkgs) {
        execSync(`npm pack --pack-destination "${tgzDir}" --silent`, { cwd: p.dir, stdio: "pipe" });
      }
    } finally {
      for (const [pj, orig] of restores) writeFileSync(pj, orig);
    }

    const tarballs: Record<string, string> = {};
    for (const p of pkgs) {
      const fn = p.name.replace("@", "").replace("/", "-") + "-" + p.version + ".tgz";
      tarballs[p.name] = `file:${join(tgzDir, fn)}`;
    }

    const profiles: ReadonlyArray<{
      readonly label: string;
      readonly deps: Readonly<Record<string, string>>;
      readonly allowedProviderSdks: ReadonlySet<string>;
    }> = [
      {
        label: "reactive-agents (default umbrella)",
        deps: { "reactive-agents": tarballs["reactive-agents"]! },
        allowedProviderSdks: new Set(),
      },
      {
        label: "@reactive-agents/runtime (slim modular)",
        deps: { "@reactive-agents/runtime": tarballs["@reactive-agents/runtime"]! },
        allowedProviderSdks: new Set(),
      },
      {
        label: "@reactive-agents/runtime + @anthropic-ai/sdk",
        deps: {
          "@reactive-agents/runtime": tarballs["@reactive-agents/runtime"]!,
          "@anthropic-ai/sdk": "^0.30.0",
        },
        allowedProviderSdks: new Set(["@anthropic-ai/sdk"]),
      },
    ];

    const results: MeasureResult[] = [];
    for (const [idx, profile] of profiles.entries()) {
      const dir = join(scratch, `profile-${idx}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify(
          {
            name: `measure-profile-${idx}`,
            version: "1.0.0",
            type: "module",
            dependencies: profile.deps,
            overrides: tarballs,
          },
          null,
          2,
        ),
      );
      execSync("npm install --no-audit --no-fund --silent", { cwd: dir, stdio: "pipe" });
      const nm = join(dir, "node_modules");
      const bytes = dirBytes(nm);
      const duOut = execSync(`du -sm "${nm}"`, { encoding: "utf8" }).trim();
      const diskMB = Number(duOut.split(/\s+/)[0] ?? 0);

      let packageCount = 0;
      const top: Array<{ name: string; bytes: number }> = [];
      for (const entry of readdirSync(nm)) {
        if (entry.startsWith(".")) continue;
        const full = join(nm, entry);
        if (entry.startsWith("@")) {
          const subs = readdirSync(full);
          packageCount += subs.length;
          top.push({ name: `${entry}/* (${subs.length})`, bytes: dirBytes(full) });
        } else {
          packageCount += 1;
          top.push({ name: entry, bytes: dirBytes(full) });
        }
      }
      top.sort((a, b) => b.bytes - a.bytes);

      const hasOtel = existsSync(join(nm, "@opentelemetry"));
      const installedProviderSdks = PROVIDER_SDK_PACKAGES.filter((sdk) =>
        existsSync(join(nm, sdk)),
      );
      const unexpectedSdks = installedProviderSdks.filter(
        (sdk) => !profile.allowedProviderSdks.has(sdk),
      );
      if (hasOtel || unexpectedSdks.length > 0) {
        throw new Error(
          `${profile.label}: leaked optional peer(s) into fresh npm install: ` +
            [hasOtel ? "@opentelemetry/*" : "", ...unexpectedSdks].filter(Boolean).join(", "),
        );
      }

      results.push({
        label: profile.label,
        logicalMB: Number((bytes / (1024 * 1024)).toFixed(1)),
        diskMB,
        packageCount,
        hasOtel,
        installedProviderSdks,
        topContributors: top.slice(0, 6).map((t) => ({
          name: t.name,
          mb: Number((t.bytes / (1024 * 1024)).toFixed(1)),
        })),
      });
    }

    return results;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function main(): number {
  const args = process.argv.slice(2);
  const measure = args.includes("--measure");
  const rootArg = args.find((a) => !a.startsWith("--"));
  const root = rootArg ? resolve(rootArg) : resolve(dirname(fileURLToPath(import.meta.url)), "..");

  const gaps = checkSlimInstall(root);
  if (gaps.length > 0) {
    for (const g of gaps) console.log(g);
    console.log(`check-slim-install: ${gaps.length} optional-peer / lazy-import violation(s)`);
    return 1;
  }
  console.log("check-slim-install: optional-peer and lazy-import boundaries verified");

  if (measure) {
    const results = measureCleanInstalls(root);
    for (const r of results) {
      console.log(
        `\n[measure] ${r.label}\n` +
          `  logical: ${r.logicalMB} MB | disk (du -sm): ${r.diskMB} MB | packages: ${r.packageCount}\n` +
          `  top: ${r.topContributors.map((t) => `${t.name} ${t.mb} MB`).join(", ")}`,
      );
    }
  }
  return 0;
}

if (import.meta.main) process.exit(main());
