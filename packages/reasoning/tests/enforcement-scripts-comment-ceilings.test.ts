// Run: bun test packages/reasoning/tests/enforcement-scripts-comment-ceilings.test.ts
//
// Red-on-cut test for scripts/check-comment-ceilings.sh, the comment ratchet:
//   - green on the real tree (baseline matches current counts);
//   - adding one `//` line to a baselined file FAILS naming the file;
//   - removing it turns the run green again;
//   - JSDoc, directives and trailing comments are not counted;
//   - non-JSDoc block comment lines are counted;
//   - a scoped file with no baseline entry has ceiling 0;
//   - count below ceiling passes with a lower-the-ceiling hint;
//   - an empty scan root FAILS.
// Fixtures run against throwaway trees under tmpdir with a patched copy of the
// script; the production tree is never mutated.

import { describe, it, expect, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "check-comment-ceilings.sh");
const SCOPE = "packages/reasoning/src/kernel/loop";

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function makeDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `comment-ceil-${name}-`));
  scratch.push(dir);
  return dir;
}

function scriptWithBaseline(entries: readonly string[]): string {
  const original = readFileSync(SCRIPT, "utf8");
  const patched = original.replace(
    /COMMENT_BASELINE=\([^#]*?\n\)/s,
    `COMMENT_BASELINE=(\n${entries.map((e) => `  "${e}"`).join("\n")}\n)`,
  );
  if (patched === original && entries.length > 0) {
    throw new Error("baseline patch did not apply: COMMENT_BASELINE literal drifted");
  }
  const path = join(makeDir("script"), "check-comment-ceilings.sh");
  writeFileSync(path, patched);
  return path;
}

function makeTree(files: Record<string, string>): string {
  const root = makeDir("tree");
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return root;
}

function run(root: string, script: string): { code: number; out: string } {
  const r = spawnSync("bash", [script, root], { encoding: "utf8" });
  return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
}

const FILE = `${SCOPE}/a.ts`;

describe("check-comment-ceilings.sh", () => {
  it("is green on the real tree", () => {
    const r = spawnSync("bash", [SCRIPT], { encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it("fails when a // line is added, passes when it is removed", () => {
    const script = scriptWithBaseline([`${FILE}:1`]);
    const base = "// one\nexport const a = 1\n";
    expect(run(makeTree({ [FILE]: base }), script).code).toBe(0);
    const grown = run(makeTree({ [FILE]: `// two\n${base}` }), script);
    expect(grown.code).toBe(1);
    expect(grown.out).toContain(`${FILE}: 2 comment lines, ceiling 1`);
    expect(run(makeTree({ [FILE]: base }), script).code).toBe(0);
  });

  it("does not count JSDoc, directives, shebang or trailing comments", () => {
    const body = [
      "#!/usr/bin/env bun",
      "/**",
      " * Public doc.",
      " */",
      "// eslint-disable-next-line no-console",
      "// @ts-expect-error fixture",
      "// ENVELOPE-EXEMPT: reason",
      "/* istanbul ignore next */",
      "export const a = 1 // trailing",
      "",
    ].join("\n");
    const r = run(makeTree({ [FILE]: body }), scriptWithBaseline([]));
    expect(r.out).toBe("comment ceilings hold\n");
    expect(r.code).toBe(0);
  });

  it("counts every line of a non-JSDoc block comment", () => {
    const body = "/*\n * restates code\n * more\n */\nexport const a = 1\n";
    const r = run(makeTree({ [FILE]: body }), scriptWithBaseline([`${FILE}:3`]));
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${FILE}: 4 comment lines, ceiling 3`);
  });

  it("gives a scoped file with no baseline entry ceiling 0", () => {
    const r = run(makeTree({ [FILE]: "// new\n" }), scriptWithBaseline([]));
    expect(r.code).toBe(1);
    expect(r.out).toContain("ceiling 0");
  });

  it("passes below the ceiling with a lower-the-ceiling hint", () => {
    const r = run(makeTree({ [FILE]: "// one\n" }), scriptWithBaseline([`${FILE}:5`]));
    expect(r.code).toBe(0);
    expect(r.out).toContain("lower the ceiling");
  });

  it("ignores test files and out-of-scope trees", () => {
    const root = makeTree({
      [FILE]: "export const a = 1\n",
      [`${SCOPE}/a.test.ts`]: "// test comment\n",
      "packages/other/src/x.ts": "// out of scope\n",
    });
    expect(run(root, scriptWithBaseline([])).code).toBe(0);
  });

  it("fails on an empty scan root", () => {
    const r = run(makeDir("empty"), scriptWithBaseline([]));
    expect(r.code).toBe(1);
    expect(r.out).toContain("SCAN-EMPTY");
  });
});
