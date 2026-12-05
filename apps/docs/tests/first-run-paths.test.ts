/**
 * First-run paths pin (new-user audit 2026-12-05, P3/P4).
 *
 * A reader copies the first code they see. Two failure classes from that audit
 * are pinned here:
 *
 * 1. The root README Quick Start must run on Node as written: npm writes a
 *    CommonJS package.json, and the example uses top-level await, so the Node
 *    steps need `npm pkg set type=module`, a file name and a run command.
 * 2. On the entry pages, a block that constructs an agent must carry its own
 *    import. The docs typecheck gate (scripts/check-doc-examples.ts) injects
 *    missing framework imports, so it cannot catch a block that fails with
 *    `ReferenceError: createAgent is not defined` when pasted. Blocks that only
 *    use an agent built earlier (`agent.run(...)`) are continuations and stay
 *    allowed; a block can opt out with the `docs-skip-typecheck` marker.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const DOCS = join(REPO_ROOT, "apps/docs/src/content/docs");

/** The pages a new user lands on first (audit scope), plus the root README. */
const ENTRY_PAGES = [
  "README.md",
  "apps/docs/src/content/docs/guides/quickstart.mdx",
  "apps/docs/src/content/docs/guides/your-first-agent.mdx",
  "apps/docs/src/content/docs/guides/local-models.mdx",
  "apps/docs/src/content/docs/cookbook/local-agent-ollama.md",
  "apps/docs/src/content/docs/guides/build-ai-agents-typescript.mdx",
] as const;

interface CodeBlock {
  readonly line: number;
  readonly info: string;
  readonly code: string;
  readonly skipped: boolean;
}

/** Fenced ts/typescript blocks with their info string and skip-marker state. */
function tsBlocks(text: string): CodeBlock[] {
  const lines = text.split("\n");
  const out: CodeBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i]!.match(/^\s*```(ts|typescript)\b(.*)$/);
    if (!open) continue;
    let skipped = false;
    for (let j = i - 1; j >= 0 && j >= i - 3; j--) {
      const t = lines[j]!.trim();
      if (t === "") continue;
      skipped = t.includes("docs-skip-typecheck") || t.includes("skip-typecheck");
      break;
    }
    const buf: string[] = [];
    let k = i + 1;
    while (k < lines.length && !/^\s*`{3,}\s*$/.test(lines[k]!)) buf.push(lines[k++]!);
    out.push({ line: i + 1, info: open[2] ?? "", code: buf.join("\n"), skipped });
    i = k;
  }
  return out;
}

const constructsAgent = (code: string): boolean =>
  /\bReactiveAgents\.create\(|\bcreateAgent\(/.test(code);
const hasFrameworkImport = (code: string): boolean =>
  /^\s*import\s[^;]*from\s+["']reactive-agents["']/m.test(code);

describe("first-run paths", () => {
  it("README Quick Start gives Node readers an ESM project, a file name and run commands", () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    const start = readme.indexOf("## Quick Start");
    const end = readme.indexOf("\n## ", start + 1);
    expect(start).toBeGreaterThan(-1);
    const section = readme.slice(start, end === -1 ? undefined : end);
    expect(section).toContain("npm pkg set type=module");
    expect(section).toContain("index.ts");
    expect(section).toContain("bun run index.ts");
    expect(section).toContain("npx tsx index.ts");
    // One package manager per block: a pasted block must not run both.
    for (const m of section.matchAll(/```bash\n([\s\S]*?)```/g)) {
      const body = m[1]!;
      expect(/\bbun (add|init)\b/.test(body) && /\bnpm (install|init)\b/.test(body)).toBe(false);
    }
  });

  it("entry-page blocks that build an agent carry their own import", () => {
    const offenders: string[] = [];
    for (const rel of ENTRY_PAGES) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      for (const b of tsBlocks(text)) {
        if (b.skipped || !constructsAgent(b.code)) continue;
        if (!hasFrameworkImport(b.code)) offenders.push(`${rel}:${b.line}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("docs blocks titled as a file carry their import when they build an agent", () => {
    const offenders: string[] = [];
    const glob = new Bun.Glob("**/*.{md,mdx}");
    for (const rel of glob.scanSync({ cwd: DOCS })) {
      const text = readFileSync(join(DOCS, rel), "utf8");
      for (const b of tsBlocks(text)) {
        if (b.skipped || !/\btitle=/.test(b.info) || !constructsAgent(b.code)) continue;
        if (!hasFrameworkImport(b.code)) offenders.push(`${rel}:${b.line}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no entry page logs the whole result.metadata object", () => {
    const offenders: string[] = [];
    for (const rel of ENTRY_PAGES) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      text.split("\n").forEach((l, i) => {
        if (/console\.log\(\s*result\.metadata\s*\)/.test(l)) offenders.push(`${rel}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
