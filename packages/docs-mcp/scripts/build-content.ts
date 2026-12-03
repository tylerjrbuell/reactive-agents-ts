/**
 * Build `generated/content.json`: the docs pages, consumer skills and examples the MCP server
 * answers from. Runs before tsup in `bun run build`; the file ships in the npm tarball through
 * `files`, so the published server needs no network access.
 *
 * Usage: bun packages/docs-mcp/scripts/build-content.ts [--list-excluded]
 *
 * `--list-excluded` prints each file under apps/examples/src that the example index leaves out, with
 * the reason (the rule is `exampleExclusion` in src/build/collect.ts).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectContent, collectExamples, CONTENT_SOURCES } from "../src/build/collect.js";
import { UNRESOLVED_METRIC } from "../src/build/docs-site.js";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(pkgDir, "../..");
const manifest: unknown = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const version =
  typeof manifest === "object" && manifest !== null && "version" in manifest && typeof manifest.version === "string"
    ? manifest.version
    : "0.0.0";

const result = await collectContent(repoRoot, version);
if ("_tag" in result) {
  process.stderr.write(`docs-mcp build-content: ${result.message}\n`);
  process.exit(1);
}

const out = join(pkgDir, "generated", "content.json");
mkdirSync(dirname(out), { recursive: true });
const json = JSON.stringify(result);
writeFileSync(out, json);
process.stdout.write(
  `docs-mcp: ${result.docs.length} docs, ${result.skills.length} skills, ${result.examples.length} examples ` +
    `(v${version}, ${(json.length / 1024).toFixed(0)} KB) -> generated/content.json\n`,
);

// Pages per kind and per sidebar group, so a page that lost its kind or its sidebar entry is seen at build time.
const tally = (keys: readonly string[]): string => {
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  return [...counts].map(([k, n]) => `${n} ${k}`).join(", ");
};
process.stdout.write(
  `docs-mcp: kinds: ${tally(result.docs.map((d) => d.docType))} (${result.docs.filter((d) => d.mixed).length} mixed, ` +
    `${result.docs.filter((d) => d.releaseNote).length} release notes)\n` +
    `docs-mcp: groups: ${tally([...result.groups, ""].flatMap((g) => result.docs.filter((d) => d.group === g).map(() => (g !== "" ? g : "(no sidebar entry)"))))}\n`,
);

// A `{metrics.*}` number the tracked data files cannot give is written as UNRESOLVED_METRIC; name the pages.
const unresolved = result.docs.filter((d) => d.body.includes(UNRESOLVED_METRIC)).map((d) => d.path);
if (unresolved.length > 0)
  process.stdout.write(`docs-mcp: ${unresolved.length} pages hold a metric with no tracked source, shown as "${UNRESOLVED_METRIC}": ${unresolved.join(", ")}\n`);

// Say what the example index left out, so a new example that drops out is seen at build time.
const { excluded } = collectExamples(join(repoRoot, CONTENT_SOURCES.examples));
const byReason = new Map<string, string[]>();
for (const x of excluded) byReason.set(x.reason, [...(byReason.get(x.reason) ?? []), x.path]);
const summary = [...byReason].map(([reason, paths]) => `${paths.length} ${reason}`).join(", ");
process.stdout.write(`docs-mcp: ${excluded.length} files under ${CONTENT_SOURCES.examples} not indexed as examples (${summary})\n`);
if (process.argv.includes("--list-excluded")) for (const x of excluded) process.stdout.write(`  ${x.reason}\t${x.path}\n`);
