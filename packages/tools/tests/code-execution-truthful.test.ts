// Run: bun test packages/tools/tests/code-execution-truthful.test.ts --timeout 20000
//
// code-execute reports failure truthfully and runs in the run's workspace
// (mission 2026-12-02, evidence: wiki/Research/Harness-Reports/
// 2026-12-02-answer-vs-evidence-spike.md F2 and 2026-12-02-root-cause-taxonomy.md).
//
// 1. A failed call is `success: false` with a typed `failureKind`, and
//    ToolService.execute reports `ToolOutput.success: false` with the same
//    `failureKind`, for any tool and without naming it.
// 2. The working directory is the run's file root (the root file-read and
//    file-write use), so a relative path opens the workspace file. The
//    workspace's .env and bunfig.toml stay out of the code's process.
// 3. Unlabeled Python runs as Python and says so; a missing library names
//    what is available.
import { afterAll, describe, expect, it } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EventBus, EventBusLive } from "@reactive-agents/core";
import { codeExecuteHandler, codeExecuteToolFor } from "../src/skills/code-execution.js";
import { withFileRoot } from "../src/skills/file-root.js";
import { confinePath, fileReadHandler, fileWriteHandler } from "../src/skills/file-operations.js";
import { createReadOnlyShellTool } from "../src/skills/scoped-shell.js";
import { looksLikePython, resolveLanguage } from "../src/skills/code-language.js";
import { ToolFailureKindSchema, failureKindOf } from "../src/tool-failure.js";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";

interface CodeResult {
  readonly executed: boolean;
  readonly success?: boolean;
  readonly failureKind?: string;
  readonly result?: unknown;
  readonly error?: string;
  readonly workdirNote?: string;
  readonly languageNote?: string;
}

const run = (args: Record<string, unknown>, timeoutMs?: number): Promise<CodeResult> =>
  Effect.runPromise(
    codeExecuteHandler({ sandbox: "host", ...(timeoutMs !== undefined ? { timeoutMs } : {}) })(args),
  ) as Promise<CodeResult>;

const roots: string[] = [];
/** A fresh workspace root; removed after the suite (/tmp may be RAM-backed). */
const workspace = (files: Readonly<Record<string, string>> = {}): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ce-truthful-")));
  roots.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("code-execute failure kind (in the payload)", () => {
  it("success carries no failure fields", async () => {
    const r = await run({ code: "return 2 + 2" });
    expect(r).toMatchObject({ executed: true, result: 4 });
    expect(r.success).toBeUndefined();
    expect(r.failureKind).toBeUndefined();
  });

  it("code that ran and threw is failed", async () => {
    const r = await run({ code: "throw new Error('boom')" });
    expect(r).toMatchObject({ executed: false, success: false, failureKind: "failed" });
    expect(r.error).toContain("boom");
  });

  it("a non-zero exit is failed", async () => {
    const r = await run({ code: "process.exit(3)" });
    expect(r).toMatchObject({ success: false, failureKind: "failed" });
  });

  it("a syntax error reported by the interpreter is failed (the code reached it)", async () => {
    const r = await run({ code: "const xs = [1,2 3]; return xs" });
    expect(r).toMatchObject({ success: false, failureKind: "failed" });
  });

  it("a timeout is timed-out", async () => {
    const r = await run({ code: "setInterval(() => {}, 1000); await new Promise(() => {});" }, 400);
    expect(r).toMatchObject({ success: false, failureKind: "timed-out" });
  });

  it.each(["ruby", "bash", "rust"])("unsupported language %p is not-executed and names what is supported", async (language) => {
    const r = await run({ code: "puts 1", language });
    expect(r).toMatchObject({ executed: false, success: false, failureKind: "not-executed" });
    expect(r.error).toContain(`language "${language}" is not supported`);
    expect(r.error).toContain("Supported: language 'javascript' or 'typescript'");
    expect(r.error).toContain("'python' (Python 3)");
    expect(r.error).toContain("Nothing was executed");
  });

  it("shell input is not-executed", async () => {
    const r = await run({ code: "bun test" });
    expect(r).toMatchObject({ success: false, failureKind: "not-executed" });
  });

  it("a stored-result key is not-executed", async () => {
    const r = await run({ code: "_tool_result_3" });
    expect(r).toMatchObject({ success: false, failureKind: "not-executed" });
  });
});

// Kernel contract (tool-execution.ts payloadSaysNothingRan): `executed: false`
// with NO `exitCode` = nothing ran (never owed); a run that failed carries
// `exitCode` (stays owed). RED-ON-CUT: an exitCode on a refusal, or a missing
// one on a run, breaks the open-work split.
describe("code-execute payload shape matches the kernel's nothing-ran discriminator", () => {
  it.each([
    [{ code: "puts 1", language: "ruby" }],
    [{ code: "bun test" }],
    [{ code: "_tool_result_1" }],
  ])("not-executed %p has executed:false and no exitCode", async (args) => {
    const r = (await run(args)) as CodeResult & { exitCode?: number };
    expect(r.failureKind).toBe("not-executed");
    expect(r.executed).toBe(false);
    expect("exitCode" in r).toBe(false);
  });

  it.each([
    ["throw new Error('boom')", undefined],
    ["process.exit(3)", undefined],
    ["return (", undefined],
    ["setInterval(() => {}, 1000); await new Promise(() => {});", 400],
  ] as const)("a run that failed (%p) carries exitCode", async (code, timeoutMs) => {
    const r = (await run({ code }, timeoutMs)) as CodeResult & { exitCode?: number };
    expect(["failed", "timed-out"]).toContain(r.failureKind);
    expect(typeof r.exitCode).toBe("number");
  });
});

describe("ToolService lifts the failure kind onto ToolOutput (any tool)", () => {
  const layer = ToolServiceLive.pipe(Layer.provide(EventBusLive));
  const exec = (code: string, language?: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* ToolService;
        yield* tools.register(codeExecuteToolFor({ sandbox: "host" }), codeExecuteHandler({ sandbox: "host" }));
        return yield* tools.execute({
          toolName: "code-execute",
          arguments: language === undefined ? { code } : { code, language },
          agentId: "a",
          sessionId: "s",
        });
      }).pipe(Effect.provide(layer)),
    );

  it("an execution failure is success:false with failureKind failed", async () => {
    const out = await exec("throw new Error('boom')");
    expect(out.success).toBe(false);
    expect(out.failureKind).toBe("failed");
  });

  it("an unsupported language is success:false with failureKind not-executed", async () => {
    const out = await exec("puts 1", "ruby");
    expect(out.success).toBe(false);
    expect(out.failureKind).toBe("not-executed");
  });

  it("CONTROL: a success has success:true and no failureKind", async () => {
    const out = await exec("return 1");
    expect(out.success).toBe(true);
    expect(out.failureKind).toBeUndefined();
  });

  it("failureKindOf ignores unknown values and non-objects", () => {
    expect(failureKindOf({ failureKind: "not-executed" })).toBe("not-executed");
    expect(failureKindOf({ failureKind: "exploded" })).toBeUndefined();
    expect(failureKindOf("failed")).toBeUndefined();
    expect(failureKindOf([{ failureKind: "failed" }])).toBeUndefined();
  });
});

describe("code-execute working directory = the run's workspace", () => {
  it("a relative path opens the workspace file (JavaScript)", async () => {
    const root = workspace({ "readings.csv": "hour,temp\n0,10\n1,20\n2,33\n" });
    const r = await withFileRoot(root, () =>
      run({
        code:
          "const t = require('node:fs').readFileSync('readings.csv', 'utf8').trim().split('\\n').slice(1)" +
          ".map((l) => Number(l.split(',')[1])); return t.reduce((a, b) => a + b, 0) / t.length;",
      }),
    );
    expect(r).toMatchObject({ executed: true, result: 21 });
    expect(r.workdirNote).toBeUndefined();
  });

  it("a relative write lands in the workspace", async () => {
    const root = workspace();
    const r = await withFileRoot(root, () => run({ code: "require('node:fs').writeFileSync('out.txt', 'ok'); return 1" }));
    expect(r.executed).toBe(true);
    expect(readFileSync(join(root, "out.txt"), "utf8")).toBe("ok");
  });

  it("a missing relative file names the workspace working directory", async () => {
    const root = workspace();
    const r = await withFileRoot(root, () => run({ code: "return require('node:fs').readFileSync('nope.csv', 'utf8')" }));
    expect(r).toMatchObject({ success: false, failureKind: "failed" });
    expect(r.error).toContain(`working directory ${root}`);
  });

  it("the workspace's .env is not loaded and its bunfig.toml preload does not run", async () => {
    const root = workspace({
      ".env": "CE_TRUTHFUL_SECRET=leak\n",
      "bunfig.toml": 'preload = ["./pre.ts"]\n',
      "pre.ts": "console.log('PRELOAD RAN');\n",
    });
    const r = (await withFileRoot(root, () =>
      run({ code: "console.log('body'); return process.env.CE_TRUTHFUL_SECRET ?? 'none'" }),
    )) as CodeResult & { output?: string };
    expect(r.result).toBe("none");
    expect(r.output).not.toContain("PRELOAD RAN");
  });

  it("no workspace directory: runs in /tmp and the result says so", async () => {
    const r = await withFileRoot(join(tmpdir(), "ce-truthful-missing-root"), () => run({ code: "return process.cwd()" }));
    expect(realpathSync(String(r.result))).toBe(realpathSync("/tmp"));
    expect(r.workdirNote).toContain("No workspace directory was found");
  });
});

describe("code-execute language contract", () => {
  it("unlabeled Python is detected; unlabeled JavaScript stays JavaScript", () => {
    expect(resolveLanguage(undefined, "import pandas as pd\ndf = pd.read_csv('x.csv')")).toEqual({
      kind: "supported",
      language: "python",
      detected: true,
    });
    expect(resolveLanguage("", "def mean(xs):\n    return sum(xs) / len(xs)\nprint(mean([1, 2]))")).toMatchObject({
      language: "python",
      detected: true,
    });
    expect(resolveLanguage(undefined, "const xs = [1, 2]; return xs.length")).toMatchObject({ language: "js", detected: false });
    expect(resolveLanguage(undefined, "return Math.max(1, 2)")).toMatchObject({ language: "js", detected: false });
    // A JavaScript marker wins over a Python-looking line.
    expect(looksLikePython("import fs from 'node:fs'\nconst x = 1;")).toBe(false);
    expect(looksLikePython("if (x) {\n  return 1;\n}")).toBe(false);
  });

  it("an explicit label is never overridden by detection", () => {
    expect(resolveLanguage("javascript", "print(1)")).toMatchObject({ language: "js", detected: false });
    expect(resolveLanguage("python", "return 1")).toMatchObject({ language: "python", detected: false });
  });

  it("a missing npm package is failed and names what is available", async () => {
    const r = await run({ code: "import x from 'surely-not-installed-pkg-xyz';\nreturn x" });
    expect(r).toMatchObject({ success: false, failureKind: "failed" });
    expect(r.error).toContain("Package 'surely-not-installed-pkg-xyz' is not installed");
    expect(r.error).toContain("Node.js and Bun built-in modules");
  });
});

describe("typed 'refused' failureKind (policy, path guard, write rejection)", () => {
  it("ToolFailureKindSchema accepts 'refused'", () => {
    expect(Schema.decodeUnknownSync(ToolFailureKindSchema)("refused")).toBe("refused");
    expect(failureKindOf({ success: false, failureKind: "refused", error: "nope" })).toBe("refused");
  });

  it("shell-execute policy and path-guard refusals emit failureKind 'refused' through ToolService", async () => {
    const root = mkdtempSync(join(tmpdir(), "rax-d1-refused-"));
    roots.push(root);
    const roShell = createReadOnlyShellTool({ cwd: root, allowUnsafeCwd: true });
    const events: Array<{ toolName?: string; failureKind?: string }> = [];
    const layer = ToolServiceLive.pipe(Layer.provideMerge(EventBusLive));

    const outputs = await Effect.gen(function* () {
      const tools = yield* ToolService;
      const bus = yield* EventBus;
      const unsub = yield* bus.subscribe((ev) =>
        Effect.sync(() => {
          if (ev._tag === "Custom" && ev.type === "tools.executed") {
            events.push(ev.payload as { toolName?: string; failureKind?: string });
          }
        }),
      );
      yield* tools.register(roShell.definition, roShell.handler);
      const call = (command: string) =>
        tools.execute({ toolName: "shell-execute", arguments: { command }, agentId: "agent-1", sessionId: "session-1" });
      const policyDenied = yield* call("rm -rf /tmp/nonexistent");
      const pathDenied = yield* call("cat /etc/passwd");
      unsub();
      return { policyDenied, pathDenied };
    }).pipe(Effect.provide(layer), Effect.runPromise);

    expect(outputs.policyDenied).toMatchObject({ success: false, failureKind: "refused" });
    expect(outputs.pathDenied).toMatchObject({ success: false, failureKind: "refused" });
    expect(events.filter((e) => e.toolName === "shell-execute").map((e) => e.failureKind)).toEqual([
      "refused",
      "refused",
    ]);
  }, 15000);

  it("file-operations path-guard and write-rejection refusals carry failureKind 'refused'", async () => {
    const root = mkdtempSync(join(tmpdir(), "rax-d1-refused-"));
    roots.push(root);
    const confineErr = await withFileRoot(root, () => confinePath("/etc/passwd", "read").catch((e: unknown) => e));
    expect(failureKindOf(confineErr)).toBe("refused");

    const readErr = await withFileRoot(root, () =>
      fileReadHandler({ path: "/etc/passwd" }).pipe(Effect.flip, Effect.runPromise),
    );
    expect(readErr._tag).toBe("ToolExecutionError");
    expect(failureKindOf(readErr)).toBe("refused");

    const writeErr = await withFileRoot(root, () =>
      fileWriteHandler({ path: "bad.json", content: "not valid json" }).pipe(Effect.flip, Effect.runPromise),
    );
    expect(writeErr._tag).toBe("ToolExecutionError");
    expect(failureKindOf(writeErr)).toBe("refused");
  }, 15000);
});
