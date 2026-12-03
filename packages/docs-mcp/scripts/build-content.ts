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

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(pkgDir, "../..");
const manifest: unknown = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const version =
  typeof manifest === "object" && manifest !== null && "version" in manifest && typeof manifest.version === "string"
    ? manifest.version
    : "0.0.0";

const result = collectContent(repoRoot, version);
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

// Say what the example index left out, so a new example that drops out is seen at build time.
const { excluded } = collectExamples(join(repoRoot, CONTENT_SOURCES.examples));
const byReason = new Map<string, string[]>();
for (const x of excluded) byReason.set(x.reason, [...(byReason.get(x.reason) ?? []), x.path]);
const summary = [...byReason].map(([reason, paths]) => `${paths.length} ${reason}`).join(", ");
process.stdout.write(`docs-mcp: ${excluded.length} files under ${CONTENT_SOURCES.examples} not indexed as examples (${summary})\n`);
if (process.argv.includes("--list-excluded")) for (const x of excluded) process.stdout.write(`  ${x.reason}\t${x.path}\n`);
