// Run: bun run repo test packages/runtime/tests/seam-readonly-shell-no-background.test.ts
//
// Seam pin: an agent with the read-only shell gets no background process
// service, even when the runtime provides one. `readOnlyShellConfig` drops the
// service so nothing outlives the call; the tool init layer must not add it back.
//
// Every cell builds a real agent (scripted model) over a REAL
// BackgroundProcessService passed through `.withLayers()`, and sends the same
// call. Only `terminal` differs. `cat` is a command the read-only classifier
// allows, so a refusal here comes from `background: true`, not from the command.
//
// Decision rule: the command ran in the background when the service has a
// record of it (finished records are retained, so an empty list means nothing
// started). It ran in the foreground when the file's text is in the tool result.
//
// RED-ON-CUT: giving the service to every shell in tool-init-layer.ts makes all
// read-only cells fail and leaves the plain terminal cells green.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import {
  BackgroundProcessService,
  MANAGE_PROCESSES_TOOL_NAME,
  ToolService,
  makeBackgroundProcessService,
  readOnlyShellConfig,
  type ShellExecuteConfig,
} from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/index.js";

const MARKER = "FILE-TEXT-9c41";
const COMMAND = "cat marker.txt";
const dir = mkdtempSync(join(tmpdir(), "ra-readonly-bg-"));
writeFileSync(join(dir, "marker.txt"), `${MARKER}\n`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type ShellCall = { readonly success: boolean; readonly text: string };

/** Build an agent with `terminal`, run one `background: true` call, report what happened. */
const runBackgroundCall = async (terminal: ShellExecuteConfig) => {
  const scope = await Effect.runPromise(Scope.make());
  try {
    const service = await Effect.runPromise(
      makeBackgroundProcessService({ killGraceMs: 150 }).pipe(Scope.extend(scope)),
    );
    const agent = await ReactiveAgents.create()
      .withName("readonly-shell-background")
      .withProvider("test")
      .withTestScenario([
        { toolCall: { name: "shell-execute", args: { command: COMMAND, background: true } } },
        { text: "FINAL ANSWER: done." },
      ])
      .withTools({ terminal })
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withRequiredTools({ adaptive: false })
      .withMaxIterations(4)
      .withLayers(Layer.succeed(BackgroundProcessService, service))
      .build();
    try {
      const calls: ShellCall[] = [];
      await agent.subscribe((e: AgentEvent) => {
        if (e._tag === "ToolCallCompleted" && e.toolName === "shell-execute") {
          calls.push({ success: e.success, text: JSON.stringify(e) });
        }
      });
      await agent.run("read the marker file");
      const tools = await agent.runtime.runPromise(
        Effect.flatMap(ToolService, (ts) => ts.listTools()),
      );
      const started = await Effect.runPromise(service.list());
      return { calls, tools: tools.map((t) => t.name), started: started.map((p) => p.command) };
    } finally {
      await agent.dispose();
    }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
};

describe("read-only shell with a background process service in the runtime", () => {
  const readOnlyShells: ReadonlyArray<readonly [string, ShellExecuteConfig]> = [
    ["the readOnlyShellConfig() preset", readOnlyShellConfig({ cwd: dir })],
    ["a terminal config with readOnlyShell: true", { cwd: dir, readOnlyShell: true }],
  ];

  for (const [name, terminal] of readOnlyShells) {
    it(`${name}: background: true fails and the command does not run`, async () => {
      const { calls, started } = await runBackgroundCall(terminal);
      expect(started).toEqual([]);
      expect(calls.map((c) => c.success)).toEqual([false]);
      expect(calls[0]!.text).not.toContain(MARKER);
    }, 30_000);

    it(`${name}: manage-processes is not registered`, async () => {
      const { tools } = await runBackgroundCall(terminal);
      expect(tools).toContain("shell-execute");
      expect(tools).not.toContain(MANAGE_PROCESSES_TOOL_NAME);
    }, 30_000);
  }
});

describe("plain terminal shell with a background process service in the runtime", () => {
  it("background: true starts the process and manage-processes is registered", async () => {
    const { calls, started, tools } = await runBackgroundCall({ cwd: dir });
    expect(calls.map((c) => c.success)).toEqual([true]);
    expect(started).toEqual([COMMAND]);
    expect(tools).toContain(MANAGE_PROCESSES_TOOL_NAME);
  }, 30_000);
});
