// Run: bun test packages/tools/tests/path-policy-seam.test.ts --timeout 20000
//
// Seam pin for skills/path-policy.ts + skills/shell-path-guard.ts: additional
// roots (read-only / read-write), `~` = the user's home, and refusals that name
// the allowed roots and how to get more. A Telegram agent rooted at the home
// dir was told "~ is outside the sandbox" and read it as "no filesystem".
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import * as fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { grepHandler } from "../src/skills/grep.js";
import {
  confinePath,
  fileEditHandler,
  fileReadHandler,
  fileWriteHandler,
  listDirectoryHandler,
  withFileRoot,
} from "../src/skills/file-operations.js";
import { ADDITIONAL_ROOTS_HINT, withAdditionalRoots, type AllowedRoot } from "../src/skills/path-policy.js";
import { checkShellInput } from "../src/skills/shell-input-denial.js";
import { shellExecuteHandler, shellInputPolicyFor } from "../src/skills/shell-execution.js";

let base: string;
let home: string; // stands in for the user's home ($HOME is pointed here)
let ws: string; // a workspace that is NOT the home dir
let ref: string; // an additional read-only root
let rw: string; // an additional read-write root
let outside: string; // in no root
const savedHome = process.env.HOME;

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "path-policy-")));
  home = path.join(base, "home");
  ws = path.join(base, "ws");
  ref = path.join(base, "ref");
  rw = path.join(base, "rw");
  outside = path.join(base, "outside");
  for (const d of [home, ws, ref, rw, outside]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(home, "notes.md"), "HOME NOTES\n");
  await fs.writeFile(path.join(ws, "a.txt"), "WS FILE\n");
  await fs.writeFile(path.join(ref, "doc.txt"), "REF NEEDLE\n");
  await fs.writeFile(path.join(outside, "s.txt"), "OUTSIDE NEEDLE\n");
  await fs.symlink(outside, path.join(ref, "escape")); // read-only root -> no root
  await fs.symlink(ref, path.join(ws, "into-ref")); // writable root -> read-only root
});
afterAll(() => fs.rm(base, { recursive: true, force: true }).catch(() => {}));
beforeEach(() => {
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = savedHome;
});

const extras = (): ReadonlyArray<AllowedRoot> => [
  { path: ref, access: "read" },
  { path: rw, access: "read-write" },
];

const inRoots = <T>(root: string, roots: ReadonlyArray<AllowedRoot>, fn: () => Promise<T>): Promise<T> =>
  withFileRoot(root, () => withAdditionalRoots(roots, fn));
const run = (handler: (a: Record<string, unknown>) => Effect.Effect<unknown, unknown>, args: Record<string, unknown>) =>
  Effect.runPromise(Effect.either(handler(args)));
const messageOf = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e);

describe("file tools: ~ means the user's home", () => {
  it("~/x inside the root (workspace AT home) is read", async () => {
    const out = await withFileRoot(home, () => run(fileReadHandler, { path: "~/notes.md" }));
    expect(out._tag).toBe("Right");
    if (out._tag === "Right") expect(String(out.right)).toContain("HOME NOTES");
  });

  it("~ outside every root is refused, naming the expansion, the root and the grant option", async () => {
    const err = await withFileRoot(ws, () => confinePath("~/notes.md", "read")).catch((e: unknown) => messageOf(e));
    expect(err).toContain("Path traversal detected: ~/notes.md resolves to " + path.join(home, "notes.md"));
    expect(err).toContain("~ is the user's home directory");
    expect(err).toContain(`working root ${ws}`);
    expect(err).toContain(ADDITIONAL_ROOTS_HINT);
  });
});

describe("file tools: additional roots", () => {
  it("a read-only root is readable by file-read, list-directory and grep", async () => {
    const read = await inRoots(ws, extras(), () => run(fileReadHandler, { path: path.join(ref, "doc.txt") }));
    expect(read._tag).toBe("Right");
    const list = await inRoots(ws, extras(), () => run(listDirectoryHandler, { path: ref }));
    expect(list._tag).toBe("Right");
    const grep = await inRoots(ws, extras(), () => run(grepHandler, { pattern: "NEEDLE", path: ref }));
    expect(grep._tag).toBe("Right");
    if (grep._tag === "Right") {
      const files = (grep.right as { matches: { file: string }[] }).matches.map((m) => m.file);
      expect(files).toEqual([path.join(ref, "doc.txt")]); // the escape link is skipped
    }
  });

  it("a read-only root is not writable: file-write and file-edit refuse and touch nothing", async () => {
    const target = path.join(ref, "new.txt");
    const write = await inRoots(ws, extras(), () => run(fileWriteHandler, { path: target, content: "x" }));
    expect(write._tag).toBe("Left");
    if (write._tag === "Left") {
      const msg = messageOf(write.left);
      expect(msg).toContain("Write not allowed");
      expect(msg).toContain(`inside ${ref}, which is a read-only root`);
      expect(msg).toContain(`Writable roots: ${ws}, ${rw}`);
      expect(msg).toContain(ADDITIONAL_ROOTS_HINT);
    }
    expect(existsSync(target)).toBe(false);
    const edit = await inRoots(ws, extras(), () =>
      run(fileEditHandler, { path: path.join(ref, "doc.txt"), oldText: "REF", newText: "HACKED" }),
    );
    expect(edit._tag).toBe("Left");
    expect(await fs.readFile(path.join(ref, "doc.txt"), "utf-8")).toBe("REF NEEDLE\n");
  });

  it("a read-write root is writable", async () => {
    const out = await inRoots(ws, extras(), () => run(fileWriteHandler, { path: path.join(rw, "out.txt"), content: "ok" }));
    expect(out._tag).toBe("Right");
    expect(await fs.readFile(path.join(rw, "out.txt"), "utf-8")).toBe("ok");
  });

  it("a symlink out of a read-only root is refused", async () => {
    const err = await inRoots(ws, extras(), () => confinePath(path.join(ref, "escape", "s.txt"), "read")).catch(messageOf);
    expect(err).toContain("Path traversal detected");
    expect(err).toContain(`Allowed roots: ${ws} (read-write), ${ref} (read-only), ${rw} (read-write)`);
  });

  it("a symlink from the writable root into a read-only root cannot be written through", async () => {
    const err = await inRoots(ws, extras(), () => confinePath("into-ref/sneak.txt", "write")).catch(messageOf);
    expect(err).toContain("Write not allowed");
    expect(existsSync(path.join(ref, "sneak.txt"))).toBe(false);
  });

  it("defaults (no additional roots): the root alone, other paths refused as before", async () => {
    expect(await withFileRoot(ws, () => confinePath("a.txt", "read"))).toBe(path.join(ws, "a.txt"));
    const err = await withFileRoot(ws, () => confinePath(path.join(ref, "doc.txt"), "read")).catch(messageOf);
    expect(err).toStartWith(
      `Path traversal detected: ${path.join(ref, "doc.txt")} resolves to ${path.join(ref, "doc.txt")}, outside the working root ${ws}. ` +
        "Relative paths resolve relative to the working root;",
    );
    expect(err).not.toContain("Allowed roots:"); // one root: already named
  });

  it("refusal guidance uses plain surface-neutral workspace/tool-configuration wording with no raw SDK jargon", async () => {
    expect(ADDITIONAL_ROOTS_HINT).not.toContain(".withTools(");
    expect(ADDITIONAL_ROOTS_HINT).not.toContain("additionalRoots:");
    expect(ADDITIONAL_ROOTS_HINT.toLowerCase()).toContain("workspace settings");
    expect(ADDITIONAL_ROOTS_HINT.toLowerCase()).toContain("tool configuration");

    const outsideErr = await withFileRoot(ws, () => confinePath(path.join(outside, "s.txt"), "read")).catch(messageOf);
    expect(outsideErr).toContain(path.join(outside, "s.txt"));
    expect(outsideErr).toContain(ws);
    expect(outsideErr).toContain(ADDITIONAL_ROOTS_HINT);
    expect(outsideErr).not.toContain(".withTools(");

    const readOnlyWrite = await inRoots(ws, extras(), () =>
      run(fileWriteHandler, { path: path.join(ref, "blocked.txt"), content: "x" }),
    );
    expect(readOnlyWrite._tag).toBe("Left");
    if (readOnlyWrite._tag === "Left") {
      const msg = messageOf(readOnlyWrite.left);
      expect(msg).toContain("Write not allowed");
      expect(msg).toContain(ref);
      expect(msg).not.toContain(".withTools(");
    }
  });
});

describe("shell path check", () => {
  const policy = shellInputPolicyFor();
  const check = (command: string, dir: string, roots: ReadonlyArray<AllowedRoot> = []) =>
    checkShellInput({ command }, policy, dir, roots);

  it("~/x inside the sandbox runs, rewritten to the real home (the shell's HOME is scratch)", () => {
    const v = check("cat ~/notes.md", home);
    expect(v).toEqual({ denied: false, command: `cat ${home}/notes.md` });
  });

  it("~ outside the sandbox is refused, naming the expansion, the sandbox and the grant option", () => {
    const v = check("ls ~/notes.md", ws);
    expect(v.denied).toBe(true);
    if (v.denied) {
      expect(v.error).toContain(`"~/notes.md" means the user's home directory (${path.join(home, "notes.md")})`);
      expect(v.error).toContain(`outside the sandbox (${ws})`);
      expect(v.error).toContain(ADDITIONAL_ROOTS_HINT);
    }
  });

  it("~user and quoted-~ forms are refused; a quoted literal '~/x' is not expanded", () => {
    expect(check("cat ~root/.bashrc", home).denied).toBe(true);
    expect(check('cat ~"/x"', home).denied).toBe(true);
    expect(check("echo '~/x'", ws)).toEqual({ denied: false, command: "echo '~/x'" });
  });

  it("absolute path outside: names the sandbox and the grant option", () => {
    const v = check("ls /", ws);
    expect(v.denied).toBe(true);
    if (v.denied) {
      expect(v.error).toContain(`Absolute path "/" is outside the sandbox (${ws})`);
      expect(v.error).toContain(ADDITIONAL_ROOTS_HINT);
    }
  });

  it("long-flag git refs (--refs/heads/..., --refs/tags/..., --refs/remotes/...) are allowed while real absolute paths remain blocked", () => {
    expect(check("git show-ref --heads --refs/heads/main", ws).denied).toBe(false);
    expect(check("git show-ref --refs/tags/v1.0.0", ws).denied).toBe(false);
    expect(check("git show-ref --refs/remotes/origin/main", ws).denied).toBe(false);
    expect(check("cat /etc/passwd", ws).denied).toBe(true);
    expect(check("grep foo --file=/etc/passwd", ws).denied).toBe(true);
    expect(check("git diff --output=/tmp/outside", ws).denied).toBe(true);
    expect(check("git show-ref --refs/heads/../../etc/passwd", ws).denied).toBe(true);
  });

  it("read-only root: read programs pass; writers and redirects are refused", () => {
    expect(check(`cat ${ref}/doc.txt | grep NEEDLE`, ws, extras()).denied).toBe(false);
    const cp = check(`cp ${ref}/doc.txt ./copy.txt`, ws, extras());
    expect(cp.denied).toBe(true);
    if (cp.denied) expect(cp.error).toContain(`Write not allowed: the command names ${ref}/doc.txt (in read-only root ${ref})`);
    expect(check(`tee ${ref}/x.txt`, ws, extras()).denied).toBe(true);
    expect(check(`cat ${ref}/doc.txt > ${ref}/y.txt`, ws, extras()).denied).toBe(true);
  });

  it("read-write root: writers pass", () => {
    expect(check(`cp a.txt ${rw}/a.txt`, ws, extras()).denied).toBe(false);
  });

  it("executes: an additional root is readable and ~ resolves to the real home", async () => {
    const handler = shellExecuteHandler({ cwd: ws, allowUnsafeCwd: true });
    const fromRef = (await withAdditionalRoots(extras(), () =>
      Effect.runPromise(handler({ command: `cat ${ref}/doc.txt` })),
    )) as { executed: boolean; output: string };
    expect(fromRef.executed).toBe(true);
    expect(fromRef.output).toContain("REF NEEDLE");
    const atHome = shellExecuteHandler({ cwd: home, allowUnsafeCwd: true });
    const fromHome = (await Effect.runPromise(atHome({ command: "cat ~/notes.md" }))) as { executed: boolean; output: string };
    expect(fromHome.executed).toBe(true);
    expect(fromHome.output).toContain("HOME NOTES");
  }, 20000);
});
