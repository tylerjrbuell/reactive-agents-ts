#!/usr/bin/env bun
/**
 * docs:sync:check — deterministic docs-vs-code sync ledger.
 *
 * Rule-based, git-history-driven drift detector: apps/docs/scripts/docs-sync-ledger.json
 * pairs code paths with the doc paths that must move with them. For each
 * rule, this script walks `git log <lastSha>..HEAD -- <codePaths>`:
 *
 *   - no commits touch codePaths           → in sync, nothing to do
 *   - commits touch codePaths AND docPaths  → docs moved together, auto-advance
 *   - commits touch codePaths, docPaths didn't → DRIFT, exit 1
 *
 * A rule with `versionHeaderTrigger` (e.g. CHANGELOG.md ↔ What's New) swaps
 * "any commit touched this file" for "a NEW dated `## [X.Y.Z]` header exists
 * at HEAD that wasn't there at lastSha" — CHANGELOG.md accumulates entries
 * under `## [Unreleased]` between releases, and firing on every one of those
 * would make the gate go red on routine commits, not just at release cuts.
 *
 * This needs no LLM judgment for the two easy cases — only real drift
 * (code moved, docs didn't) surfaces for a human/agent to fix. Ledger
 * baselines are commit SHAs, so this requires full git history
 * (`actions/checkout@v4` with `fetch-depth: 0`, or a local non-shallow clone).
 *
 * Usage:
 *   bun run docs:sync:check                  # report + fail on drift, no writes
 *   bun run docs:sync:check --update          # also advance clean/auto-synced rules to HEAD
 *   bun run docs:sync:check --ack <id[,id...]> # force-advance specific rule(s): "reviewed, no doc change needed"
 *   bun run docs:sync:check --ack-all          # force-advance every rule to HEAD
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { CURRENT_VERSION } from "../src/content/indicators";
import { goldenRunProblems, MAX_MINORS_BEHIND } from "./golden-run-freshness";
import { scanRepo } from "./stale-claims";
import { pagesMissingTopic, runInventory } from "./ia-inventory";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const LEDGER_PATH = resolve(import.meta.dir, "docs-sync-ledger.json");

interface Rule {
  id: string;
  description: string;
  codePaths: string[];
  docPaths: string[];
  lastSha: string;
  /**
   * Optional: one of codePaths. When set, trigger only on a NEW dated
   * `## [X.Y.Z]` header appearing at HEAD that wasn't present at lastSha —
   * not on every commit that merely edits the file (e.g. Unreleased entries).
   */
  versionHeaderTrigger?: string;
}

interface Ledger {
  rules: Rule[];
}

function git(args: string[]): string {
  const result = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function shaExists(sha: string): boolean {
  return spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: REPO_ROOT }).status === 0;
}

function commitsTouching(sinceSha: string, paths: string[]): string[] {
  const out = git(["log", "--format=%h %s", `${sinceSha}..HEAD`, "--", ...paths]);
  return out.length > 0 ? out.split("\n") : [];
}

const VERSION_HEADER = /^## \[(\d+\.\d+\.\d+)\]/gm;

function versionHeadersAt(sha: string, path: string): Set<string> {
  const result = spawnSync("git", ["show", `${sha}:${path}`], { cwd: REPO_ROOT, encoding: "utf8" });
  if (result.status !== 0) return new Set(); // file didn't exist at that commit
  return new Set([...result.stdout.matchAll(VERSION_HEADER)].map((m) => m[1]));
}

function hasNewVersionHeader(sinceSha: string, path: string): boolean {
  const before = versionHeadersAt(sinceSha, path);
  const after = versionHeadersAt("HEAD", path);
  return [...after].some((v) => !before.has(v));
}

const args = process.argv.slice(2);
const updateAll = args.includes("--update");
const ackAll = args.includes("--ack-all");
const ackFlagIndex = args.indexOf("--ack");
const ackIds = ackFlagIndex >= 0 ? (args[ackFlagIndex + 1] ?? "").split(",").filter(Boolean) : [];

const ledger: Ledger = JSON.parse(readFileSync(LEDGER_PATH, "utf8"));
const head = git(["rev-parse", "HEAD"]);

const knownIds = new Set(ledger.rules.map((r) => r.id));
for (const id of ackIds) {
  if (!knownIds.has(id)) {
    console.warn(`⚠ --ack ${id}: no such rule in ${LEDGER_PATH} — check for a typo.`);
  }
}

let drift = false;
let ledgerChanged = false;

for (const rule of ledger.rules) {
  const forced = ackAll || ackIds.includes(rule.id);

  if (!shaExists(rule.lastSha)) {
    console.warn(
      `⚠ ${rule.id}: baseline commit ${rule.lastSha.slice(0, 8)} not found (shallow clone or rewritten history) — skipping. Re-baseline with --ack ${rule.id}.`,
    );
    continue;
  }

  const allCodeCommits = commitsTouching(rule.lastSha, rule.codePaths);
  const triggered = rule.versionHeaderTrigger
    ? hasNewVersionHeader(rule.lastSha, rule.versionHeaderTrigger)
    : allCodeCommits.length > 0;
  // Reported/considered commits: for a version-header rule this is still the
  // full commit list (useful context), but the sync decision above only
  // looks at whether a new dated header actually landed.
  const codeCommits = triggered ? allCodeCommits : [];

  if (codeCommits.length === 0) {
    if (forced) {
      rule.lastSha = head;
      ledgerChanged = true;
    }
    const untriggered = rule.versionHeaderTrigger && allCodeCommits.length > 0;
    console.log(
      untriggered
        ? `✓ ${rule.id}: ${allCodeCommits.length} commit(s) touched the file, no new version header yet`
        : `✓ ${rule.id}: no code changes since baseline`,
    );
    continue;
  }

  const docCommits = commitsTouching(rule.lastSha, rule.docPaths);

  if (docCommits.length > 0) {
    console.log(`✓ ${rule.id}: ${codeCommits.length} code commit(s), docs moved together`);
    if (updateAll || forced) {
      rule.lastSha = head;
      ledgerChanged = true;
    }
    continue;
  }

  if (forced) {
    console.log(`✓ ${rule.id}: acknowledged — ${codeCommits.length} code commit(s), no doc change needed (reviewed)`);
    rule.lastSha = head;
    ledgerChanged = true;
    continue;
  }

  drift = true;
  console.error(`✗ ${rule.id}: DRIFT — code changed, docs untouched since ${rule.lastSha.slice(0, 8)}`);
  console.error(`  ${rule.description}`);
  console.error(`  Doc paths to check: ${rule.docPaths.join(", ")}`);
  for (const c of codeCommits) console.error(`    ${c}`);
}

const staleClaims = scanRepo(REPO_ROOT);
if (staleClaims.length > 0) {
  drift = true;
  console.error("✗ stale-public-claims: known-false or contradictory claims found");
  for (const c of staleClaims) console.error(`    ${c.file}:${c.line} [${c.rule}] ${c.text}`);
}

// Golden-run freshness: the home page replays a live capture; it must carry capture provenance
// and be at most MAX_MINORS_BEHIND minors behind the derived current version.
{
  const dataDir = resolve(import.meta.dir, "../src/data");
  const problems: string[] = [];
  for (const file of ["golden-run.json", "golden-run-failed.json"]) {
    const path = resolve(dataDir, file);
    if (!existsSync(path)) {
      if (file === "golden-run.json") problems.push(`${file}: missing; run bun apps/docs/scripts/generate-golden-run.ts`);
      continue;
    }
    problems.push(...goldenRunProblems(file, JSON.parse(readFileSync(path, "utf-8")), CURRENT_VERSION));
  }
  if (problems.length > 0) {
    drift = true;
    console.error("✗ golden-run-freshness: home page capture is stale or incomplete");
    for (const p of problems) console.error(`    ${p}`);
  } else {
    console.log(`✓ golden-run-freshness: capture within ${MAX_MINORS_BEHIND} minors of the current version`);
  }
}

// IA gate: a content page without `topic` frontmatter fails (features/cortex is a listed exemption,
// see TOPIC_EXEMPT_PREFIXES). Everything else below is report-only (never sets `drift`): orphans,
// duplicate titles and missing `related`. See wiki/Reference/Docs-IA-Proposal.md.
try {
  const ia = runInventory();
  const noTopic = pagesMissingTopic(ia.pages);
  if (noTopic.length > 0) {
    drift = true;
    console.error(`✗ ia-missing-topic: ${noTopic.length} page(s) lack \`topic\` frontmatter (controlled values in src/content.config.ts)`);
    for (const s of noTopic) console.error(`    ${s === "" ? "/" : `/${s}/`}`);
  }
  const warn = (label: string, items: string[]): void => {
    if (items.length === 0) return;
    const shown = items.slice(0, 5).join(", ");
    console.warn(`⚠ ia-${label}: ${items.length} (report-only) ${shown}${items.length > 5 ? ", ..." : ""}`);
  };
  const url = (slug: string): string => (slug === "" ? "/" : `/${slug}/`);
  warn("orphans", ia.pages.filter((p) => p.orphan).map((p) => url(p.slug)));
  warn("duplicate-titles", ia.titleGroups.map((g) => `"${g.title}" x${g.slugs.length}`));
  warn("missing-related", ia.pages.filter((p) => !p.hasRelated && p.slug !== "404").map((p) => url(p.slug)));
} catch (err) {
  console.warn(`⚠ ia-inventory warnings skipped: ${err instanceof Error ? err.message : String(err)}`);
}

if (ledgerChanged) {
  writeFileSync(LEDGER_PATH, `${JSON.stringify(ledger, null, 2)}\n`);
  console.log(`\nLedger updated → ${LEDGER_PATH}`);
}

if (drift) {
  console.error(
    "\nUnresolved drift. Update the listed docs and re-run, or if no doc change is truly needed:\n  bun run docs:sync:check --ack <rule-id>",
  );
  process.exit(1);
}

console.log("\nDocs sync ledger: all rules in sync.");
