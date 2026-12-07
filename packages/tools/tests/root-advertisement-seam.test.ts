// Run: bun test packages/tools/tests/root-advertisement-seam.test.ts --timeout 20000
//
// Seam pin for skills/root-advertisement.ts: when `.withTools({ additionalRoots })`
// grants other directories, the workspace file tools say so. Path parameter
// descriptions name each root with its access, list-directory returns them,
// and a refused path names the allowed roots. A Cortex run with a read-write
// Desktop root was told by every file tool that absolute paths outside the
// working root are refused, so the model never tried the root it had.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { rootContext } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import type { ToolDefinition } from "../src/types.js";
import { makeToolRegistry } from "../src/registry/tool-registry.js";
import { grepTool } from "../src/skills/grep.js";
import { fileRootSlot } from "../src/skills/file-root.js";
import {
  confinePath,
  fileEditTool,
  fileReadHandler,
  fileReadTool,
  fileWriteHandler,
  fileWriteTool,
  listDirectoryHandler,
  listDirectoryTool,
  withFileRoot,
} from "../src/skills/file-operations.js";
import { additionalRootsSlot, withAdditionalRoots, type AllowedRoot } from "../src/skills/path-policy.js";
import { ROOT_ONLY_ABSOLUTE_RULE, advertiseAdditionalRoots } from "../src/skills/root-advertisement.js";

let base: string;
let ws: string; // the working root
let ref: string; // an additional read-only root
let rw: string; // an additional read-write root
let outside: string; // in no root

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "root-advert-")));
  ws = path.join(base, "ws");
  ref = path.join(base, "ref");
  rw = path.join(base, "rw");
  outside = path.join(base, "outside");
  for (const d of [ws, ref, rw, outside]) await fs.mkdir(d, { recursive: true });
});
afterAll(() => fs.rm(base, { recursive: true, force: true }).catch(() => {}));

const extras = (): ReadonlyArray<AllowedRoot> => [
  { path: ref, access: "read" },
  { path: rw, access: "read-write" },
];
const listed = () => `${ref} (read-only), ${rw} (read-write)`;
const pathDoc = (def: ToolDefinition): string => def.parameters.find((p) => p.name === "path")!.description;
const messageOf = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e);

describe("advertiseAdditionalRoots: path parameter descriptions", () => {
  it("no additional roots: every definition is returned unchanged (same object)", () => {
    for (const def of [fileReadTool, fileWriteTool, fileEditTool, listDirectoryTool, grepTool]) {
      expect(advertiseAdditionalRoots(def, [])).toBe(def);
    }
    expect(pathDoc(fileReadTool)).toContain(ROOT_ONLY_ABSOLUTE_RULE);
  });

  it("file-read, file-write, file-edit name each root with its access and drop the 'refused' contradiction", () => {
    for (const def of [fileReadTool, fileWriteTool, fileEditTool]) {
      const doc = pathDoc(advertiseAdditionalRoots(def, extras()));
      expect(doc).toContain(`Additional roots (use an absolute path): ${listed()}.`);
      expect(doc).toContain("inside the working root or an additional root");
      expect(doc).not.toContain(ROOT_ONLY_ABSOLUTE_RULE);
    }
  });

  it("list-directory and grep name the roots; list-directory announces the additionalRoots field", () => {
    const list = advertiseAdditionalRoots(listDirectoryTool, extras());
    expect(pathDoc(list)).toContain(`Also reachable by absolute path: ${listed()}.`);
    expect(list.description).toContain("additionalRoots: [{ path, access }]");
    expect(pathDoc(advertiseAdditionalRoots(grepTool, extras()))).toContain(`Also reachable by absolute path: ${listed()}.`);
  });

  it("only built-in workspace file tools change: other tools and other sources keep their text", () => {
    const foreign: ToolDefinition = { ...fileReadTool, source: "mcp" };
    expect(advertiseAdditionalRoots(foreign, extras())).toBe(foreign);
    const other: ToolDefinition = { ...fileReadTool, name: "web-fetch" };
    expect(advertiseAdditionalRoots(other, extras())).toBe(other);
  });
});

describe("tool registry: descriptions follow the active run's roots", () => {
  const withRegistry = <A>(f: (r: Effect.Effect.Success<typeof makeToolRegistry>) => Effect.Effect<A, unknown>) =>
    Effect.flatMap(makeToolRegistry, (r) =>
      Effect.zipRight(r.register(fileReadTool, () => Effect.succeed("")), f(r)),
    );
  const inRun = <A, E>(effect: Effect.Effect<A, E>, roots?: ReadonlyArray<AllowedRoot>) =>
    effect.pipe(
      withRunScope(
        rootContext(`roots-${roots === undefined ? "none" : "set"}`, "agent-r"),
        bindRun(fileRootSlot, ws),
        ...(roots !== undefined ? [bindRun(additionalRootsSlot, roots)] : []),
      ),
    );

  it("a run with additional roots bound sees them in list, get and the function-calling format", async () => {
    const [listedDefs, got, fc] = await Effect.runPromise(
      inRun(withRegistry((r) => Effect.all([r.list(), r.get("file-read"), r.toFunctionCallingFormat()])), extras()),
    );
    expect(pathDoc(listedDefs[0]!)).toContain(`Additional roots (use an absolute path): ${listed()}.`);
    expect(pathDoc(got.definition)).toContain(`Additional roots (use an absolute path): ${listed()}.`);
    expect(JSON.stringify(fc)).toContain(`Additional roots (use an absolute path): ${listed()}.`);
  });

  // The run path binds the roots through run slots (bindRun), not the ALS helper.
  // A synchronous slot read is only valid on a running fiber, and handlers cross
  // into async code; reads after an await used to see no roots at all.
  it("list-directory in a run returns the bound additionalRoots (read after the handler's awaits)", async () => {
    const out = await Effect.runPromise(inRun(listDirectoryHandler({ path: "." }), extras()));
    expect(out).toMatchObject({
      root: ws,
      additionalRoots: [
        { path: ref, access: "read" },
        { path: rw, access: "read-write" },
      ],
    });
  });

  it("file-read's repeated-root retry (confined after an await) resolves against the run's root", async () => {
    await fs.writeFile(path.join(ws, "notes.txt"), "in the run root");
    const out = await Effect.runPromise(inRun(fileReadHandler({ path: `${path.basename(ws)}/notes.txt`, lineNumbers: false }), extras()));
    expect(out).toMatchObject({ content: "in the run root", path: path.join(ws, "notes.txt") });
  });

  it("a run without additional roots (and calls outside any run) get the default description", async () => {
    const [inside, outsideRun] = await Effect.runPromise(
      Effect.all([inRun(withRegistry((r) => r.list())), withRegistry((r) => r.list())]),
    );
    expect(inside[0]).toBe(fileReadTool);
    expect(outsideRun[0]).toBe(fileReadTool);
  });

  it("a root equal to the working root is not advertised again", async () => {
    const defs = await Effect.runPromise(inRun(withRegistry((r) => r.list()), [{ path: ws, access: "read" }]));
    expect(defs[0]).toBe(fileReadTool);
  });
});

describe("list-directory and refusals name the roots", () => {
  const inRoots = <T>(roots: ReadonlyArray<AllowedRoot>, fn: () => Promise<T>): Promise<T> =>
    withFileRoot(ws, () => withAdditionalRoots(roots, fn));

  it("list-directory returns additionalRoots with their access when granted, and no field otherwise", async () => {
    const withRoots = await inRoots(extras(), () => Effect.runPromise(listDirectoryHandler({})));
    expect(withRoots).toMatchObject({
      root: ws,
      additionalRoots: [
        { path: ref, access: "read" },
        { path: rw, access: "read-write" },
      ],
    });
    const plain = await inRoots([], () => Effect.runPromise(listDirectoryHandler({})));
    expect(plain).not.toHaveProperty("additionalRoots");
  });

  it("an absolute path in no root is refused, naming every allowed root and its access", async () => {
    const err = await inRoots(extras(), () => confinePath(path.join(outside, "x.txt"), "write")).catch(messageOf);
    expect(err).toContain("Path traversal detected");
    expect(err).toContain(`Allowed roots: ${ws} (read-write), ${listed()}`);
  });

  it("a write into a read-only root says it is read only and names the writable roots", async () => {
    const out = await inRoots(extras(), () =>
      Effect.runPromise(Effect.either(fileWriteHandler({ path: path.join(ref, "new.txt"), content: "x" }))),
    );
    expect(out._tag).toBe("Left");
    if (out._tag === "Left") {
      const msg = messageOf(out.left);
      expect(msg).toContain(`inside ${ref}, which is a read-only root`);
      expect(msg).toContain(`Writable roots: ${ws}, ${rw}`);
    }
  });
});
