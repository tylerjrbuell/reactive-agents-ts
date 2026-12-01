// Run: bun test packages/tools/tests/skills/tool-cancel-kill-seam.test.ts --timeout 30000
//
// Seam pin: interrupting a tool call (terminate, stop) stops the work it
// started, not only the tool fiber. Spike 0e1dd4814 (runtime-warden): the tool
// fiber was interrupted in ~3ms, but the host shell / code-execute process
// group was killed only by the timeout, and an MCP call never told the server
// it was cancelled.
//
// RED-ON-CUT:
//  - drop the `signal` abort listener in skills/process-group.ts (or stop
//    passing `signal` from shell-execution.ts / code-execution.ts): the
//    subprocesses outlive the interrupt and the process cases fail.
//  - drop `{ signal }` from callTool in mcp/mcp-client.ts: the fixture server
//    never sees notifications/cancelled and the MCP case fails.
import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Layer } from "effect";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBusLive } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../../src/tool-service.js";
import { runProcessGroup } from "../../src/skills/process-group.js";
import { shellExecuteHandler } from "../../src/skills/shell-execution.js";
import { codeExecuteHandler } from "../../src/skills/code-execution.js";

/** Bound from the mission: everything gone within 500ms of the interrupt. */
const KILL_BOUND_MS = 500;
const FIXTURE = join(import.meta.dir, "..", "fixtures", "cancel-observing-stdio-mcp-server.ts");
const onLinux = process.platform === "linux";

/** Live (non-zombie) pids whose command line contains `token`. Linux /proc only. */
function livePidsWith(token: string): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").join(" ");
      if (!cmdline.includes(token)) continue;
      const state = readFileSync(`/proc/${entry}/stat`, "utf8").split(") ")[1]?.charAt(0);
      if (state !== "Z") pids.push(Number(entry));
    } catch {
      // process exited between readdir and read
    }
  }
  return pids.filter((p) => p !== process.pid);
}

/** Poll until `check` is true or `boundMs` passes; returns elapsed ms or -1. */
async function waitFor(check: () => boolean, boundMs: number): Promise<number> {
  const start = Date.now();
  while (Date.now() - start <= boundMs) {
    if (check()) return Date.now() - start;
    await new Promise((r) => setTimeout(r, 10));
  }
  return check() ? Date.now() - start : -1;
}

/**
 * Fork `effect`, wait until `token` processes are running, interrupt, and
 * return how long the processes took to disappear (-1: still alive after the bound).
 */
async function interruptAndMeasure(
  effect: Effect.Effect<unknown, unknown>,
  token: string,
  expectedProcs: number,
): Promise<{ started: number; goneMs: number }> {
  const fiber = Effect.runFork(effect);
  const started = await waitFor(() => livePidsWith(token).length >= expectedProcs, 5_000);
  const t0 = Date.now();
  await Effect.runPromise(Fiber.interrupt(fiber));
  const interruptMs = Date.now() - t0;
  const gone = await waitFor(() => livePidsWith(token).length === 0, KILL_BOUND_MS);
  const goneMs = gone < 0 ? -1 : gone + interruptMs;
  // Never leak: kill leftovers so a red run does not leave sleeps behind.
  for (const pid of livePidsWith(token)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  return { started, goneMs };
}

describe.skipIf(!onLinux)("host subprocess dies with the tool call", () => {
  test("runProcessGroup: abort kills the whole group (children included) at once", async () => {
    const token = "31.4159";
    const ac = new AbortController();
    const run = runProcessGroup({
      argv: ["sh", "-c", `sleep ${token} & sleep ${token}; wait`],
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      timeoutMs: 30_000,
      signal: ac.signal,
    });
    expect(await waitFor(() => livePidsWith(token).length >= 2, 5_000)).toBeGreaterThanOrEqual(0);
    const t0 = Date.now();
    ac.abort();
    const result = await Promise.race([
      run,
      new Promise<undefined>((r) => setTimeout(() => r(undefined), KILL_BOUND_MS)),
    ]);
    const gone = await waitFor(() => livePidsWith(token).length === 0, KILL_BOUND_MS);
    for (const pid of livePidsWith(token)) {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
    expect(result?.cancelled).toBe(true);
    expect(result?.timedOut).toBe(false);
    expect(gone).toBeGreaterThanOrEqual(0);
    expect(Date.now() - t0).toBeLessThan(KILL_BOUND_MS * 2);
  }, 15_000);

  test("runProcessGroup: an already-aborted signal spawns nothing", async () => {
    const ac = new AbortController();
    ac.abort();
    const marker = join(mkdtempSync(join(tmpdir(), "rax-cancel-")), "ran");
    const result = await runProcessGroup({
      argv: ["sh", "-c", `touch ${marker}`],
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      timeoutMs: 30_000,
      signal: ac.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  test("shell-execute: interrupting the handler Effect kills the pipeline within 500ms", async () => {
    const token = "32.7182";
    const handler = shellExecuteHandler({ additionalCommands: ["sleep"], timeoutMs: 30_000 });
    const { started, goneMs } = await interruptAndMeasure(
      handler({ command: `sleep ${token} | sleep ${token}` }),
      token,
      2,
    );
    expect(started).toBeGreaterThanOrEqual(0);
    expect(goneMs).toBeGreaterThanOrEqual(0);
    expect(goneMs).toBeLessThan(KILL_BOUND_MS);
  }, 15_000);

  test("code-execute (host): interrupting the handler Effect kills the code and its child within 500ms", async () => {
    const token = "33.1416";
    const code =
      `const { spawn } = require("node:child_process");\n` +
      `spawn("sleep", ["${token}"], { stdio: "ignore" });\n` +
      `await new Promise((r) => setTimeout(r, 30000));\n` +
      `return 1;`;
    const handler = codeExecuteHandler({ sandbox: "host", timeoutMs: 30_000 });
    const { started, goneMs } = await interruptAndMeasure(handler({ code }), token, 1);
    expect(started).toBeGreaterThanOrEqual(0);
    expect(goneMs).toBeGreaterThanOrEqual(0);
    expect(goneMs).toBeLessThan(KILL_BOUND_MS);
  }, 15_000);
});

describe("MCP call cancelled on interrupt (stdio integration)", () => {
  test("the server receives notifications/cancelled within 500ms of the interrupt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rax-mcp-cancel-"));
    const marker = join(dir, "cancelled");
    try {
      const program = Effect.gen(function* () {
        const tools = yield* ToolService;
        yield* tools.connectMCPServer({ name: "cx", transport: "stdio", command: "bun", args: [FIXTURE, marker] });
        const fiber = yield* Effect.fork(
          tools.execute({ toolName: "cx/slow", arguments: {}, agentId: "a", sessionId: "s" }),
        );
        yield* Effect.sleep("200 millis");
        const t0 = Date.now();
        yield* Fiber.interrupt(fiber);
        const seen = yield* Effect.promise(() => waitFor(() => existsSync(marker), KILL_BOUND_MS));
        const elapsed = seen < 0 ? -1 : Date.now() - t0;
        yield* tools.disconnectMCPServer("cx");
        return elapsed;
      }).pipe(Effect.provide(ToolServiceLive.pipe(Layer.provide(EventBusLive))));
      const elapsed = await Effect.runPromise(program);
      expect(elapsed).toBeGreaterThanOrEqual(0);
      expect(elapsed).toBeLessThan(KILL_BOUND_MS);
      expect(readFileSync(marker, "utf8")).toStartWith("cancelled");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
