/**
 * Seam pins for the tool result cache at the `ToolService.execute` boundary.
 *
 * Witness (H3 instrument mission, 2026-12-02): with tools on, the cache served
 * a `file-read` after a `file-write` with the pre-write content, and a test
 * command re-run after a fix with the old failing output (durationMs 0).
 *
 * Rules pinned here (all from tool definition metadata, never tool names):
 * - only `isCacheable: true` tools are cached; omitted means not cached;
 * - any call of a tool that does not declare `mutatesExternalState: false`
 *   clears the cache when it ends, success or failure.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EventBusLive } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";
import {
  ToolResultCacheLive,
  invalidatesCachedResults,
  isResultCacheable,
} from "../src/caching/tool-result-cache.js";
import { getFileRoot, withFileRoot } from "../src/skills/file-root.js";
import { ToolExecutionError } from "../src/errors.js";
import type { ToolDefinition, ToolOutput } from "../src/types.js";

const layer = ToolServiceLive.pipe(
  Layer.provide(EventBusLive),
  Layer.provideMerge(ToolResultCacheLive()),
);

const roots: string[] = [];
const workspace = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cache-stale-")));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const def = (name: string, extra: Partial<ToolDefinition>): ToolDefinition => ({
  name,
  description: name,
  parameters: [{ name: "path", type: "string", description: "file", required: true }],
  riskLevel: "low",
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function",
  ...extra,
});

const call = (toolName: string, args: Record<string, unknown>) =>
  Effect.flatMap(ToolService, (svc) =>
    svc.execute({ toolName, arguments: args, agentId: "a", sessionId: "s" }),
  );

const resultText = (out: ToolOutput): string => JSON.stringify(out.result);

describe("eligibility comes from metadata", () => {
  it("only isCacheable: true is cached; omitted is not", () => {
    expect(isResultCacheable({ isCacheable: true })).toBe(true);
    expect(isResultCacheable({})).toBe(false);
    expect(isResultCacheable({ isCacheable: false })).toBe(false);
  });

  it("only a declared non-mutating tool leaves the cache alone (fail closed)", () => {
    expect(invalidatesCachedResults({ mutatesExternalState: false })).toBe(false);
    expect(invalidatesCachedResults({ mutatesExternalState: true })).toBe(true);
    expect(invalidatesCachedResults({})).toBe(true);
  });
});

describe("built-in file tools: write then re-read", () => {
  it("file-read after file-write returns the new content", async () => {
    const root = workspace();
    const path = join(root, "notes.txt");
    const reads = await withFileRoot(root, () =>
      Effect.gen(function* () {
        yield* call("file-write", { path, content: "first" });
        const a = yield* call("file-read", { path });
        yield* call("file-write", { path, content: "second" });
        const b = yield* call("file-read", { path });
        return [a, b] as const;
      }).pipe(Effect.provide(layer), Effect.runPromise),
    );
    expect(readFileSync(path, "utf8")).toBe("second");
    expect(resultText(reads[0])).toContain("first");
    expect(resultText(reads[1])).toContain("second");
    expect(reads[1].metadata?.cached).toBeUndefined();
  });

  it("a file-read re-read after an outside write (plain fs, no tool call) returns the new content", async () => {
    const root = workspace();
    const path = join(root, "edited.txt");
    writeFileSync(path, "before-edit");
    const reads = await withFileRoot(root, () =>
      Effect.gen(function* () {
        const a = yield* call("file-read", { path });
        // The user's editor, a child process or a git checkout: no tool call.
        writeFileSync(path, "after-edit");
        const b = yield* call("file-read", { path });
        return [a, b] as const;
      }).pipe(Effect.provide(layer), Effect.runPromise),
    );
    expect(resultText(reads[0])).toContain("before-edit");
    expect(resultText(reads[1])).toContain("after-edit");
    expect(reads[1].metadata?.cached).toBeUndefined();
  });
});

/** A user tool that opts in to caching and reads a file relative to the run's file root. */
const cachedReader = def("cached-read", { mutatesExternalState: false, isCacheable: true });
const registerCachedReader = Effect.flatMap(ToolService, (svc) =>
  svc.register(cachedReader, (args) =>
    Effect.sync(() => readFileSync(join(getFileRoot(), String(args.path)), "utf8")),
  ),
);

describe("an opted-in tool: hit, miss after a write, scoped by file root", () => {
  it("a repeated call with no write between hits the cache; a file-write between misses it", async () => {
    const root = workspace();
    writeFileSync(join(root, "data.txt"), "v1");
    const outs = await withFileRoot(root, () =>
      Effect.gen(function* () {
        yield* registerCachedReader;
        const first = yield* call("cached-read", { path: "data.txt" });
        const repeat = yield* call("cached-read", { path: "data.txt" });
        yield* call("file-write", { path: join(root, "data.txt"), content: "v2" });
        const afterWrite = yield* call("cached-read", { path: "data.txt" });
        return { first, repeat, afterWrite };
      }).pipe(Effect.provide(layer), Effect.runPromise),
    );
    expect(outs.first.metadata?.cached).toBeUndefined();
    expect(outs.repeat.metadata?.cached).toBe(true);
    expect(outs.repeat.result).toBe("v1");
    expect(outs.afterWrite.metadata?.cached).toBeUndefined();
    expect(outs.afterWrite.result).toBe("v2");
  });

  it("the same relative path in another workspace is not served from the first one's cache", async () => {
    const a = workspace();
    const b = workspace();
    writeFileSync(join(a, "same.txt"), "from-a");
    writeFileSync(join(b, "same.txt"), "from-b");
    // One ToolService + cache shared by both workspaces, as one runtime would.
    const rt = ManagedRuntime.make(layer);
    try {
      await rt.runPromise(registerCachedReader);
      const fromA = await withFileRoot(a, () => rt.runPromise(call("cached-read", { path: "same.txt" })));
      const fromB = await withFileRoot(b, () => rt.runPromise(call("cached-read", { path: "same.txt" })));
      expect(fromA.result).toBe("from-a");
      expect(fromB.result).toBe("from-b");
    } finally {
      await rt.dispose();
    }
  });
});

describe("cache key keeps nested arguments", () => {
  it("two calls differing only by a nested field are separate entries", async () => {
    let runs = 0;
    const nested = def("nested-lookup", {
      mutatesExternalState: false,
      isCacheable: true,
      parameters: [{ name: "query", type: "object", description: "query", required: true }],
    });
    const outs = await Effect.gen(function* () {
      const svc = yield* ToolService;
      yield* svc.register(nested, (args) => Effect.sync(() => (runs++, JSON.stringify(args.query))));
      yield* call("nested-lookup", { query: { dir: "x", opts: { depth: 1 } } });
      const b = yield* call("nested-lookup", { query: { dir: "x", opts: { depth: 2 } } });
      // Same nested value, keys in another order: one entry.
      const c = yield* call("nested-lookup", { query: { opts: { depth: 2 }, dir: "x" } });
      return { b, c };
    }).pipe(Effect.provide(layer), Effect.runPromise);
    expect(outs.b.metadata?.cached).toBeUndefined();
    expect(outs.b.result).toContain('"depth":2');
    expect(outs.c.metadata?.cached).toBe(true);
    expect(runs).toBe(2);
  });
});

describe("a command-running tool is never served from cache", () => {
  it("a shell-like tool (mutatesExternalState: true, no isCacheable) re-runs on identical args", async () => {
    let runs = 0;
    const shellLike = def("run-tests", { mutatesExternalState: true, riskLevel: "high" });
    const outs = await Effect.gen(function* () {
      const svc = yield* ToolService;
      yield* svc.register(shellLike, () => Effect.sync(() => `run ${++runs}`));
      const a = yield* call("run-tests", { path: "." });
      const b = yield* call("run-tests", { path: "." });
      return [a, b] as const;
    }).pipe(Effect.provide(layer), Effect.runPromise);
    expect(runs).toBe(2);
    expect(outs[1].result).toBe("run 2");
    expect(outs[1].metadata?.cached).toBeUndefined();
  });
});

describe("a write clears cached reads", () => {
  /** A cacheable read tool over the real file, plus a write tool, both custom. */
  const setup = (write: ToolDefinition, writeFails = false) => {
    const root = workspace();
    const path = join(root, "state.txt");
    writeFileSync(path, "before");
    let reads = 0;
    const read = def("read-state", { mutatesExternalState: false, isCacheable: true });
    const program = Effect.gen(function* () {
      const svc = yield* ToolService;
      yield* svc.register(read, () => Effect.sync(() => (reads++, readFileSync(path, "utf8"))));
      yield* svc.register(write, () =>
        Effect.suspend(() => {
          writeFileSync(path, "after");
          return writeFails
            ? Effect.fail(new ToolExecutionError({ message: "wrote, then failed", toolName: write.name }))
            : Effect.succeed("ok");
        }),
      );
      const first = yield* call("read-state", { path });
      const hit = yield* call("read-state", { path });
      yield* Effect.either(call(write.name, { path }));
      const afterWrite = yield* call("read-state", { path });
      return { first, hit, afterWrite };
    });
    return program.pipe(Effect.provide(layer), Effect.runPromise).then((r) => ({ ...r, reads: () => reads }));
  };

  it("CONTROL: an opted-in read is served from cache on identical args", async () => {
    const r = await setup(def("write-state", { mutatesExternalState: true }));
    expect(r.hit.metadata?.cached).toBe(true);
    expect(r.hit.result).toBe("before");
  });

  it("a successful write tool clears the cache, so the next read sees the write", async () => {
    const r = await setup(def("write-state", { mutatesExternalState: true }));
    expect(r.afterWrite.result).toBe("after");
    expect(r.afterWrite.metadata?.cached).toBeUndefined();
    expect(r.reads()).toBe(2);
  });

  it("a write tool that FAILED after writing still clears the cache", async () => {
    const r = await setup(def("write-state", { mutatesExternalState: true }), true);
    expect(r.afterWrite.result).toBe("after");
  });

  it("a tool with no mutation metadata clears the cache (fail closed)", async () => {
    const r = await setup(def("unknown-effect", {}));
    expect(r.afterWrite.result).toBe("after");
  });
});
