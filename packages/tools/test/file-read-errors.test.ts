// Run: bun test packages/tools/test/file-read-errors.test.ts
//
// What a model saw when it read a file that wasn't there:
//
//     [Tool error: File read failed: Error: ENOENT: no such file or directory,
//      open '/tmp/.../fixtures/t2/rates.json']
//
// Two "Error:" prefixes (the handler interpolated an Error into a template),
// a raw errno, no statement of what the relative path resolved against, and no
// next step. Meanwhile `getRecoveryHint` — a function written to say exactly
// what to do next — fired only on the legacy text-parse path, so every model
// using native function calling (the default) never saw it.
//
// And the hint it WOULD have given was "→ Try a different path or verify the
// file exists." The model cannot verify that. There was no tool to look with.
//
// Three defects, one dead end. Fixed together, because a hint pointing at a
// tool that doesn't exist is worse than silence.

import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileReadHandler, withFileRoot } from "../src/skills/file-operations.js";
import { nearbyEntriesHint } from "../src/skills/file-read-heals.js";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ra-readerr-"));
  writeFileSync(join(root, "orders.json"), '{"orders":[]}');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

// `withFileRoot` is AsyncLocalStorage — the Effect must be RUN inside the
// store, not merely constructed inside it.
const readFail = async (path: string): Promise<Error> => {
  try {
    await withFileRoot(root, () => Effect.runPromise(fileReadHandler({ path })));
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected the read to fail");
};

describe("a missing file is not a transient fault", () => {
  it("ENOENT is NOT retried — it returns without burning the backoff", async () => {
    // The old handler tried 3× with 100ms + 200ms of sleep between. The answer
    // was identical each time. 300ms per miss, on the recovery path, for nothing.
    const t0 = performance.now();
    await readFail("./rates.json");
    const elapsed = performance.now() - t0;
    // The old code could not finish under 300ms. Generous ceiling; the point is
    // the sleeps are gone, not the exact number.
    expect(elapsed).toBeLessThan(250);
  });

  it("the read still succeeds for a file that exists", async () => {
    const out = await withFileRoot(root, () => Effect.runPromise(fileReadHandler({ path: "./orders.json", lineNumbers: false })));
    expect(out).toBe('{"orders":[]}');
  });
});

describe("the error tells the model where it was standing and what to do", () => {
  it("names the working root — a relative path is meaningless without it", async () => {
    // The model invented "./rates.json". Nothing in its context said what "."
    // was. That is unrecoverable by construction.
    const e = await readFail("./rates.json");
    expect(e.message).toContain(`working root: ${root}`);
  });

  it("does not double-prefix with 'Error:' from interpolating an Error", async () => {
    const e = await readFail("./rates.json");
    expect(e.message).not.toContain("Error: ENOENT");
    expect(e.message).toContain("ENOENT");
  });

  it("still identifies the failing tool", async () => {
    // Effect wraps the typed error in a FiberFailure, so match the rendered
    // text rather than reaching for a field that survives no boundary.
    const e = await readFail("./rates.json");
    expect(String(e)).toContain("File read failed");
  });
});

describe("ENOENT nearby-files hint (happy path and confinement boundary)", () => {
  it("lists nearby entries from the working root when a file is missing", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ra-nearby-happy-"));
    try {
      writeFileSync(join(ws, "zebra.txt"), "z");
      writeFileSync(join(ws, "alpha.txt"), "a");
      mkdirSync(join(ws, "docs"));

      const err = await withFileRoot(ws, () =>
        Effect.runPromise(Effect.flip(fileReadHandler({ path: "./missing.txt" }))),
      );
      expect(err.message).toContain('Nearby in ".": alpha.txt, docs/, zebra.txt');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("walks up to the nearest existing parent directory strictly inside the root", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ra-nearby-nested-"));
    try {
      mkdirSync(join(ws, "src"));
      writeFileSync(join(ws, "src", "index.ts"), "export {};");
      writeFileSync(join(ws, "src", "app.ts"), "export {};");
      writeFileSync(join(ws, "root-only.txt"), "root");

      const err = await withFileRoot(ws, () =>
        Effect.runPromise(Effect.flip(fileReadHandler({ path: "src/nonexistent/deep/file.ts" }))),
      );
      expect(err.message).toContain('Nearby in "src": app.ts, index.ts');
      expect(err.message).not.toContain("root-only.txt");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("sorts entries deterministically and bounds the list to 10 entries", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ra-nearby-bound-"));
    try {
      const names = Array.from({ length: 14 }, (_, i) => `item-${String(14 - i).padStart(2, "0")}.txt`);
      for (const name of names) writeFileSync(join(ws, name), name);

      const err = await withFileRoot(ws, () =>
        Effect.runPromise(Effect.flip(fileReadHandler({ path: "missing.txt" }))),
      );
      expect(err.message).toContain('Nearby in "." (showing 10 of 14):');
      expect(err.message).toContain("item-01.txt, item-02.txt");
      expect(err.message).toContain("item-10.txt");
      expect(err.message).not.toContain("item-11.txt");
      expect(err.message).not.toContain("item-14.txt");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("confinement: never walks above the workspace root when the root does not exist", async () => {
    const parent = mkdtempSync(join(tmpdir(), "ra-nearby-parent-"));
    try {
      writeFileSync(join(parent, "parent-secret.txt"), "do-not-leak");
      const nonexistentRoot = join(parent, "missing-workspace");

      const err = await withFileRoot(nonexistentRoot, () =>
        Effect.runPromise(Effect.flip(fileReadHandler({ path: "missing.txt" }))),
      );
      expect(err.message).toContain("ENOENT");
      expect(err.message).not.toContain("parent-secret.txt");
      expect(err.message).not.toContain("Nearby in");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("confinement: nearbyEntriesHint never leaks entries outside root or through symlinks", async () => {
    const parent = mkdtempSync(join(tmpdir(), "ra-nearby-confine-"));
    try {
      const ws = join(parent, "ws");
      const outside = join(parent, "outside");
      mkdirSync(ws);
      mkdirSync(outside);
      writeFileSync(join(parent, "parent-secret.txt"), "secret");
      writeFileSync(join(outside, "outside-secret.txt"), "secret");
      symlinkSync(outside, join(ws, "escape-link"));

      // Path outside root
      expect(await nearbyEntriesHint(join(outside, "missing.txt"), ws)).toBeUndefined();
      // Path equal to root itself (dirname is parent)
      expect(await nearbyEntriesHint(ws, ws)).toBeUndefined();
      // Symlinked directory inside root pointing outside root
      expect(await nearbyEntriesHint(join(ws, "escape-link", "missing.txt"), ws)).toBeUndefined();
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

// ─── The hint, and the path it reaches the model on. ─────────────────────────

import { existsSync, readFileSync } from "node:fs";

const actDir = join(import.meta.dir, "../../reasoning/src/kernel/capabilities/act");
const toolExec = readFileSync(join(actDir, "tool-execution.ts"), "utf8");
// getRecoveryHint's body moved to recovery-hint.ts (2026-11-10); the hint TEXT
// is asserted where it lives. Falls back to tool-execution.ts before the move.
const hintSource = existsSync(join(actDir, "recovery-hint.ts"))
  ? readFileSync(join(actDir, "recovery-hint.ts"), "utf8")
  : toolExec;

// The BEHAVIOUR of the hint — including that it never names an unexposed tool —
// is driven end-to-end in
// `packages/reasoning/tests/kernel/recovery-hint-availability.test.ts`.
// Here we only pin that the wiring exists at all, and that the dead advice is
// gone; a source-grep cannot tell you what a model receives.

describe("WIRING: the recovery hint reaches the native-FC path", () => {
  it("the native tool-error branch calls getRecoveryHint", () => {
    // It didn't. `executeNativeToolCall` returned a bare `[Tool error: ${msg}]`
    // while `getRecoveryHint` sat unused except on the legacy driver.
    const nativeBranch = toolExec.slice(toolExec.indexOf("export function executeNativeToolCall"));
    // The exposed-tool-names argument is required; a further argument (the
    // failing tool's schema, for validation errors) may follow it.
    expect(nativeBranch).toMatch(/getRecoveryHint\(toolCall\.name, msg, config\?\.exposedToolNames[,)]/);
  });

  it("the hint reads the EXPOSED schema, never the registry", () => {
    // `toolService.listTools()` includes built-ins withheld from the LLM schema.
    // Keying off it named a tool the model could not call. `tool-observe` passes
    // `ctx.schemas` — the actual toolbox for the turn.
    const observe = readFileSync(
      join(import.meta.dir, "../../reasoning/src/kernel/capabilities/act/tool-observe.ts"),
      "utf8",
    );
    expect(observe).toMatch(/exposedToolNames: new Set\(\(ctx\.schemas \?\? \[\]\)\.map\(\(s\) => s\.name\)\)/);
    // No registry lookup in the CODE. The comment explaining why still names
    // `listTools`, so strip comment lines before asserting.
    const code = toolExec
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("//") && !l.trimStart().startsWith("*"))
      .join("\n");
    expect(code).not.toMatch(/toolService\.listTools\(/);
  });

  it("the old dead-end advice is gone", () => {
    // "Try a different path or verify the file exists" — with no way to verify.
    expect(toolExec).not.toMatch(/Try a different path or verify the file exists/);
    expect(hintSource).not.toMatch(/Try a different path or verify the file exists/);
  });

  it("the hint tells it to stop guessing", () => {
    expect(hintSource).toMatch(/Do not guess again/);
  });
});
