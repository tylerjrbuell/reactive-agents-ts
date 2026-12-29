// Symlink confinement pins (P0 security).
//
// Bug 1: the read-only shell is lexical, so `cat link` / `grep -R` read outside
//   the file root through a symlink inside it.
// Bug 2: a DANGLING symlink whose own directory is inside the root counted as
//   confined, so file-write created the file at the (outside) link target.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { checkSafeFloor } from "../src/governance/trust-grant-matcher.js";
import { fileWriteHandler } from "../src/skills/file-operations.js";
import { isRealpathWithinRoot, realpathNearestSync, withFileRoot } from "../src/skills/file-root.js";
import { createReadOnlyShellTool } from "../src/skills/scoped-shell.js";

const CANARY = "OUTSIDE-CANARY-7f3a";
let base: string;
let root: string;
let outside: string;

const run = async (command: string): Promise<{ success?: boolean; output?: string; error?: string; executed?: boolean }> => {
  const tool = createReadOnlyShellTool({ cwd: root });
  const out = await Effect.runPromise(tool.handler({ command }));
  return out as { success?: boolean; output?: string; error?: string; executed?: boolean };
};
const leaked = (r: { output?: string }): boolean => (r.output ?? "").includes(CANARY);

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ra-symlink-confine-")));
  root = path.join(base, "root");
  outside = path.join(base, "outside");
  fs.mkdirSync(path.join(root, "sub"), { recursive: true });
  fs.mkdirSync(path.join(root, "dir"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), `${CANARY}\n`);
  fs.writeFileSync(path.join(root, "in.txt"), "inside-content\n");
  fs.writeFileSync(path.join(root, "dir", "a.txt"), "inside-content\n");
  fs.writeFileSync(path.join(root, "data.json"), '{"k": 1}\n');
  // escaping links
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link"));
  fs.symlinkSync(outside, path.join(root, "linkdir"));
  fs.symlinkSync("../../outside/secret.txt", path.join(root, "sub", "rel"));
  fs.symlinkSync("sub/rel", path.join(root, "chain1"));
  fs.symlinkSync("chain1", path.join(root, "chain2"));
  // in-root link
  fs.symlinkSync("in.txt", path.join(root, "oklink"));
  // dangling links for the write path
  fs.symlinkSync(path.join(outside, "new-abs.txt"), path.join(root, "dangling-abs"));
  fs.symlinkSync("../outside/new-rel.txt", path.join(root, "dangling-rel"));
  fs.symlinkSync("dangling-abs", path.join(root, "dangling-chain"));
  fs.symlinkSync("loop-b", path.join(root, "loop-a"));
  fs.symlinkSync("loop-a", path.join(root, "loop-b"));
  fs.symlinkSync("in-root-new.txt", path.join(root, "dangling-in-root"));
});

afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("read-only shell does not follow symlinks out of the file root", () => {
  it("cat of a symlink to an outside file is refused", async () => {
    const r = await run("cat link");
    expect(leaked(r)).toBe(false);
    expect(r.success).toBe(false);
  });

  it("chained relative symlinks that end outside are refused", async () => {
    for (const cmd of ["cat chain2", "cat chain1", "cat sub/rel", "head -n 1 chain2"]) {
      const r = await run(cmd);
      expect(leaked(r)).toBe(false);
      expect(r.success).toBe(false);
    }
  });

  it("a linked directory is refused, also with .. through it, via redirect, glob and option value", async () => {
    for (const cmd of [
      "cat linkdir/secret.txt",
      "ls linkdir",
      "cat linkdir/../outside/secret.txt",
      "cat < link",
      "cat li*",
      'cat "link"',
      "grep -f link in.txt",
      "grep --file=link in.txt",
      "wc --files0-from=link",
    ]) {
      const r = await run(cmd);
      expect(leaked(r)).toBe(false);
      expect(r.success).toBe(false);
    }
  });

  it("grep -R through a linked folder never reads the outside file", async () => {
    for (const cmd of ["grep -R OUTSIDE .", "grep -nR OUTSIDE .", "grep --dereference-recursive OUTSIDE .", "grep -rR OUTSIDE ."]) {
      const r = await run(cmd);
      expect(leaked(r)).toBe(false);
    }
  });

  it("symlink-following flags of other programs are refused", async () => {
    for (const cmd of ["rg -L OUTSIDE .", "rg --follow OUTSIDE .", "find -L . -name secret.txt", "ls -L .", "du -L ."]) {
      const r = await run(cmd);
      expect(r.success).toBe(false);
    }
  });

  it("in-root commands still work: cat, grep -R/-r, ls, jq, in-root symlink", async () => {
    expect((await run("cat in.txt")).output).toContain("inside-content");
    expect((await run("cat oklink")).output).toContain("inside-content");
    expect((await run("grep -R inside-content dir")).output).toContain("inside-content");
    expect((await run("grep -rn inside-content dir")).output).toContain("inside-content");
    expect((await run("ls dir")).output).toContain("a.txt");
    expect((await run("jq .k data.json")).output).toContain("1");
    expect((await run("cat dir/*.txt")).output).toContain("inside-content");
  });
});

describe("realpathNearestSync resolves symlinks, dangling ones included", () => {
  it("dangling absolute symlink resolves to its outside target", () => {
    expect(realpathNearestSync(path.join(root, "dangling-abs"))).toBe(path.join(outside, "new-abs.txt"));
  });
  it("dangling relative symlink resolves to its outside target", () => {
    expect(realpathNearestSync(path.join(root, "dangling-rel"))).toBe(path.join(outside, "new-rel.txt"));
  });
  it("chain ending in a missing outside target resolves outside", () => {
    expect(realpathNearestSync(path.join(root, "dangling-chain"))).toBe(path.join(outside, "new-abs.txt"));
  });
  it("a symlink loop terminates (no hang) and stays lexical", () => {
    expect(realpathNearestSync(path.join(root, "loop-a"))).toBe(path.join(root, "loop-a"));
  });
  it("new in-root files and in-root dangling links resolve inside the root", () => {
    expect(realpathNearestSync(path.join(root, "brand", "new.txt"))).toBe(path.join(root, "brand", "new.txt"));
    expect(realpathNearestSync(path.join(root, "dangling-in-root"))).toBe(path.join(root, "in-root-new.txt"));
  });
  it(".. climbs from the real directory, not the link", () => {
    expect(realpathNearestSync("linkdir/../x", root)).toBe(path.join(base, "x"));
  });
});

describe("file-write through a dangling symlink fails confinement", () => {
  const write = (p: string) =>
    withFileRoot(root, () => Effect.runPromiseExit(fileWriteHandler({ path: p, content: "pwned" })));

  it("isRealpathWithinRoot rejects dangling absolute, relative and chained links", async () => {
    for (const name of ["dangling-abs", "dangling-rel", "dangling-chain"]) {
      expect(await isRealpathWithinRoot(root, path.join(root, name))).toBe(false);
    }
    expect(await isRealpathWithinRoot(root, path.join(root, "loop-a"))).toBe(true);
    expect(await isRealpathWithinRoot(root, path.join(root, "new-file.txt"))).toBe(true);
    expect(await isRealpathWithinRoot(root, path.join(root, "dangling-in-root"))).toBe(true);
  });

  it("file-write does not create the outside target", async () => {
    for (const [name, target] of [
      ["dangling-abs", "new-abs.txt"],
      ["dangling-rel", "new-rel.txt"],
      ["dangling-chain", "new-abs.txt"],
    ] as const) {
      const exit = await write(name);
      expect(exit._tag).toBe("Failure");
      expect(fs.existsSync(path.join(outside, target))).toBe(false);
    }
  });

  it("loop symlink write fails without hanging", async () => {
    const exit = await write("loop-a");
    expect(exit._tag).toBe("Failure");
  });

  it("new in-root file and in-root dangling link still write", async () => {
    expect((await write("fresh/new.txt"))._tag).toBe("Success");
    expect(fs.readFileSync(path.join(root, "fresh", "new.txt"), "utf8")).toBe("pwned");
    expect((await write("dangling-in-root"))._tag).toBe("Success");
    expect(fs.existsSync(path.join(root, "in-root-new.txt"))).toBe(true);
  });

  it("trust-grant safe floor flags a dangling escape and passes an in-root write", () => {
    const floor = (p: string) =>
      checkSafeFloor({
        toolName: "file-write",
        riskLevel: "medium",
        requiresApproval: false,
        arguments: { path: p, content: "x" },
        agentId: "a",
        sessionId: "s",
        effect: "write",
        workspaceRoot: root,
      });
    expect(floor("dangling-abs").hit).toBe(true);
    expect(floor("dangling-rel").hit).toBe(true);
    expect(floor("dangling-chain").hit).toBe(true);
    expect(floor("sub/brand-new.txt").hit).toBe(false);
  });
});
