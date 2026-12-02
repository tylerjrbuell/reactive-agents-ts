/**
 * code-execute relative imports. The code runs from a temp file and Bun
 * resolves relative imports against the importing file, so `./m.mjs` never
 * finds the workspace module even though the working directory is the
 * workspace. The failure must say why and name the absolute path to use
 * (witness: H3 instrument mission, 2026-12-02, "Cannot find module ./m.mjs"
 * with no hint).
 */
import { afterAll, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { codeExecuteHandler } from "../src/skills/code-execution.js";
import { withFileRoot } from "../src/skills/file-root.js";

interface CodeResult {
  readonly executed: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

const run = (root: string, code: string): Promise<CodeResult> =>
  withFileRoot(root, () =>
    Effect.runPromise(codeExecuteHandler({ sandbox: "host" })({ code })) as Promise<CodeResult>,
  );

const runPy = (root: string, code: string): Promise<CodeResult> =>
  withFileRoot(root, () =>
    Effect.runPromise(codeExecuteHandler({ sandbox: "host" })({ code, language: "python" })) as Promise<CodeResult>,
  );

const roots: string[] = [];
const workspace = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ce-relimport-")));
  roots.push(dir);
  writeFileSync(join(dir, "m.mjs"), "export const x = 42;\n");
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("code-execute relative import", () => {
  it("a static relative import fails with the temp-file cause and the absolute path to use", async () => {
    const root = workspace();
    const r = await run(root, 'import { x } from "./m.mjs";\nreturn x;');
    expect(r.executed).toBe(false);
    expect(r.error).toContain("temporary file");
    expect(r.error).toContain(join(root, "m.mjs"));
    // Not mistaken for a missing npm package.
    expect(r.error).not.toContain("is not installed");
  }, 20_000);

  it("a dynamic relative import gets the same hint", async () => {
    const root = workspace();
    const r = await run(root, 'const m = await import("./m.mjs"); return m.x;');
    expect(r.executed).toBe(false);
    expect(r.error).toContain("temporary file");
    expect(r.error).toContain(join(root, "m.mjs"));
  }, 20_000);

  const hasPython = Bun.which("python3") !== null;

  it.skipIf(!hasPython)("Python: importing a workspace module names the temp-file cause, not a missing package", async () => {
    const root = workspace();
    writeFileSync(join(root, "helpers.py"), "X = 7\n");
    const r = await runPy(root, "import helpers\nprint(helpers.X)");
    expect(r.executed).toBe(false);
    expect(r.error).toContain("temporary file");
    expect(r.error).toContain(`sys.path.insert(0, ${JSON.stringify(root)})`);
    expect(r.error).not.toContain("is not installed");
  }, 20_000);

  it.skipIf(!hasPython)("CONTROL (Python): a module absent from the workspace keeps the missing-package hint", async () => {
    const root = workspace();
    const r = await runPy(root, "import pandas_not_here\n");
    expect(r.error).toContain("is not installed");
    expect(r.error).not.toContain("temporary file");
  }, 20_000);

  it.skipIf(!hasPython)("CONTROL (Python): the sys.path fix the hint gives works", async () => {
    const root = workspace();
    writeFileSync(join(root, "helpers.py"), "X = 7\n");
    const r = await runPy(root, `import sys; sys.path.insert(0, ${JSON.stringify(root)})\nimport helpers\nprint(helpers.X)`);
    expect(r.executed).toBe(true);
    expect(r.result).toBe("7");
  }, 20_000);

  it("CONTROL: the absolute path the hint names works", async () => {
    const root = workspace();
    const r = await run(root, `const m = await import(${JSON.stringify(join(root, "m.mjs"))}); return m.x;`);
    expect(r.executed).toBe(true);
    expect(r.result).toBe(42);
  }, 20_000);
});
