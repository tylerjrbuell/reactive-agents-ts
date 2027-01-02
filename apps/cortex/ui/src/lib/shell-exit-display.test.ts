import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { get, writable } from "svelte/store";
import type { RunState } from "./stores/run-store.js";
import { createTraceStore } from "./stores/trace-store.js";
import { foldStrategyRun, initialStrategyRun, reactLoopOf, strategyStepOf } from "@reactive-agents/ui-core";
import { loopCallsOf, nonZeroShellExitOf, parseShellResult, shellExitUnknown, stderrSummaryLabel } from "./shell-exit-display.js";
import { renderComponent } from "./components/kit/test-render.js";

/** What core's `renderShellResult` gives for `sh -c "echo OUT_LINE; echo ERR_LINE >&2; exit 2"`. */
const QA_TEXT = "OUT_LINE\n\n\n[stderr]\nERR_LINE\n\n\n[exit code 2]";

/** The collapsible stderr section of a rendered card, or an empty string. */
const stderrBlock = (html: string): string => /<details[^>]*data-testid="shell-stderr"[^]*?<\/details>/.exec(html)?.[0] ?? "";

describe("shell-exit-display", () => {
  it("parses structured { exitCode, stdout, stderr } JSON for shell-execute", () => {
    const raw = JSON.stringify({ exitCode: 127, stdout: "", stderr: "sh: 1: foobar: not found\n" });
    const parsed = parseShellResult("shell-execute", raw);
    expect(parsed).toEqual({
      exitCode: 127,
      nonZero: true,
      stdout: "",
      stderr: "sh: 1: foobar: not found\n",
      note: "",
      badgeLabel: "exit 127",
    });
  });

  it("reads the rendered text of a command with stdout, stderr and a non-zero exit", () => {
    expect(parseShellResult("shell-execute", QA_TEXT)).toEqual({
      exitCode: 2,
      nonZero: true,
      stdout: "OUT_LINE\n",
      stderr: "ERR_LINE\n",
      note: "",
      badgeLabel: "exit 2",
    });
  });

  it("shows a timeout's note apart from its output", () => {
    const parsed = parseShellResult("shell-execute", "step 1\n\n\n[note]\nTimed out.\n\n[exit code 137]");
    expect(parsed).toMatchObject({ stdout: "step 1\n", stderr: "", note: "Timed out.", exitCode: 137 });
  });

  it("reads stored JSON objects that name stdout `output`", () => {
    const raw = JSON.stringify({ executed: true, output: "a\n", stderr: "b\n", exitCode: 3, truncated: false, note: "n" });
    expect(parseShellResult("shell-execute", raw)).toMatchObject({ exitCode: 3, stdout: "a\n", stderr: "b\n", note: "n" });
  });

  it("reads stored text without the [stderr] marker: the output is stdout, the badge stays", () => {
    const parsed = parseShellResult("shell-execute", "sh: 1: foo: not found\n\n\n[exit code 127]");
    expect(parsed).toMatchObject({ badgeLabel: "exit 127", stdout: "sh: 1: foo: not found\n", stderr: "" });
  });

  it("does not take an exit code from the output of a command that exited 0", () => {
    expect(parseShellResult("shell-execute", "last run: exit code: 1\n")).toBeNull();
    expect(parseShellResult("shell-execute", "log:\n\n[exit code 3]\ndone\n")).toBeNull();
    // Trimming this text would turn its last line into an exit code tag.
    expect(parseShellResult("shell-execute", "log:\n\n[exit code 3]\n")).toBeNull();
    expect(parseShellResult("shell-execute", '{"exitCode":1}\n')).toBeNull();
    expect(parseShellResult("shell-execute", 'report: {"exitCode":1,"stdout":"x"}\n')).toBeNull();
  });

  it("drops the kernel's preview lines from stdout and keeps the sign that it was cut", () => {
    const preview =
      '[shell-execute result — compressed preview]\nline 1\nline 2\n  ...98 more lines\n[preview only; full result stored as "_tool_result_1". Read the rest with recall("_tool_result_1", lineStart: 2, lineCount: 40)]\n\n[stderr]\nboom\n\n[exit code 1]';
    expect(parseShellResult("shell-execute", preview)).toMatchObject({
      exitCode: 1,
      stdout: "line 1\nline 2\n  ...98 more lines",
      stderr: "boom",
    });
    // An older preview had its hint after the exit code.
    const older = '[shell-execute result — compressed preview]\nline 1\n\n[exit code 1]\n[preview only; full result stored as "_tool_result_1"]';
    expect(parseShellResult("shell-execute", older)).toMatchObject({ exitCode: 1, stdout: "line 1" });
  });

  /** What the kernel gives for an oversize shell result: `oversizeNotice`, and `oversizeStandIn` around it when there is stderr. */
  const shellNotice = (head: string, tail = ""): string =>
    `[shell-execute result: 60032 bytes, too large to show here (preview only). Saved in full as .rax/runs/01RUN/_tool_result_1.txt.]\nRead it with file-read({"path":".rax/runs/01RUN/_tool_result_1.txt"}).\nIt starts: ${head}${tail}`;

  it("drops the oversize notice's lines from stdout and keeps stderr and the exit code", () => {
    const result = shellNotice("OUT_1 OUT_2 OU", "\n\n[stderr]\nERR_1\n\n\n[exit code 2]");
    const stdout = "OUT_1 OUT_2 OU… (60,032 bytes in full)";
    expect(parseShellResult("shell-execute", result)).toMatchObject({ exitCode: 2, stdout, stderr: "ERR_1\n" });
    const [row] = loopCallsOf([{ name: "shell-execute", result }]);
    expect(row).toMatchObject({ exitCode: 2, result: `${stdout} [stderr] ERR_1 [exit code 2]` });
  });

  it("reads no exit code from the start of an oversize output that is JSON", () => {
    expect(parseShellResult("shell-execute", shellNotice('{"exitCode":1, "stdout":"x", "rows":[1, 2'))).toBeNull();
  });

  it("knows when a cut result no longer says how the command ended", () => {
    expect(shellExitUnknown({ name: "shell-execute", result: "x".repeat(50), resultTruncated: true })).toBe(true);
    expect(shellExitUnknown({ name: "shell-execute", result: QA_TEXT, resultTruncated: true })).toBe(false);
    expect(shellExitUnknown({ name: "shell-execute", result: "ok" })).toBe(false);
    expect(shellExitUnknown({ name: "file-read", result: "x", resultTruncated: true })).toBe(false);
  });

  it("marks exitCode 0 as nonZero: false while keeping stdout/stderr intact", () => {
    const raw = JSON.stringify({ exitCode: 0, stdout: "ok\n", stderr: "warn: deprecated\n" });
    const parsed = parseShellResult("shell-execute", raw);
    expect(parsed?.exitCode).toBe(0);
    expect(parsed?.nonZero).toBe(false);
    expect(parsed?.stdout).toBe("ok\n");
    expect(parsed?.stderr).toBe("warn: deprecated\n");
  });

  it("handles kernel-wrapped previews and truncated JSON fallback", () => {
    const wrapped = `[shell-execute result — compressed preview]\n{"exitCode":1,"stdout":"partial","stderr":"boom"`;
    const parsed = parseShellResult("shell-execute", wrapped);
    expect(parsed?.exitCode).toBe(1);
    expect(parsed?.nonZero).toBe(true);
    expect(parsed?.badgeLabel).toBe("exit 1");
  });

  it("parses the kernel `[exit code N]` tag", () => {
    const tail = (tag: string) => `line one\nline two\n\n${tag}`;
    expect(parseShellResult("shell-execute", tail("[exit code 1]"))?.exitCode).toBe(1);
    expect(parseShellResult("shell-execute", tail("[exit code 1]"))?.badgeLabel).toBe("exit 1");
    const zero = parseShellResult("shell-execute", tail("[exit code 0]"));
    expect(zero?.exitCode).toBe(0);
    expect(zero?.nonZero).toBe(false);
    expect(parseShellResult("shell-execute", tail("[exit code 127]"))?.nonZero).toBe(true);
  });

  it("does not treat bare `exit 1` prose without a separator as an exit code", () => {
    expect(parseShellResult("shell-execute", "script said exit 1 somewhere")).toBeNull();
  });

  it("returns null for non-shell tools", () => {
    expect(parseShellResult("file-read", JSON.stringify({ exitCode: 1, stderr: "x" }))).toBeNull();
    expect(parseShellResult("shell-execute", undefined)).toBeNull();
  });

  it("finds the latest non-zero shell exit in a call list and formats stderr line counts", () => {
    const found = nonZeroShellExitOf([
      { name: "shell-execute", status: "completed", result: JSON.stringify({ exitCode: 0, stdout: "ok", stderr: "" }) },
      { name: "shell-execute", status: "completed", result: JSON.stringify({ exitCode: 1, stdout: "", stderr: "line1\nline2\n" }) },
    ]);
    expect(found?.badgeLabel).toBe("exit 1");
    expect(stderrSummaryLabel("one\n")).toBe("stderr (1 line)");
    expect(stderrSummaryLabel("one\ntwo\n")).toBe("stderr (2 lines)");
  });

  it("renders amber exit-code badge instead of green check in ReactLoopRows for non-zero shell-execute", async () => {
    // Through the same steps as the transcript: the result becomes one line before the rows see it.
    const rowsFor = (result: string) => {
      const calls = loopCallsOf([{ id: "call-1", name: "shell-execute", status: "done" as const, iteration: 1, args: { command: "x" }, result, durationMs: 42 }]);
      return renderComponent(join(import.meta.dir, "components/strategy/ReactLoopRows.svelte"), { loop: reactLoopOf({ steps: [], calls, ended: false }) });
    };
    for (const [result, badge] of [[QA_TEXT, "exit 2"], ['{"exitCode":1,"stdout":"","stderr":"failed"}', "exit 1"]] as const) {
      const html = await rowsFor(result);
      expect(html).toContain('data-status="warn"');
      expect(html).toContain('data-testid="shell-exit-badge"');
      expect(html).toContain(badge);
    }
    const ok = await rowsFor("all good\n");
    expect(ok).toContain('data-status="done"');
    expect(ok).not.toContain("shell-exit-badge");
  });

  it("shows the exit code in the live transcript's loop rows and tool group", async () => {
    const html = await renderComponent(join(import.meta.dir, "components/ChatTranscript.svelte"), {
      turn: {
        id: 1,
        role: "assistant",
        content: "",
        tokensUsed: 0,
        ts: 1,
        streaming: true,
        strategyRun: foldStrategyRun(initialStrategyRun, strategyStepOf("reactive:main")!),
        toolCalls: [{ id: "c1", name: "shell-execute", status: "done", iteration: 1, args: { command: "x" }, result: QA_TEXT }],
      },
    });
    const action = /<span[^>]*data-testid="loop-action"[^]*?data-testid="loop-observation"/.exec(html)?.[0] ?? "";
    expect(action).toContain('data-status="warn"');
    expect(action).toContain("exit 2");
  });

  const timelineOf = (call: Record<string, unknown>): Promise<string> =>
    renderComponent(join(import.meta.dir, "components/ChatTurnTimeline.svelte"), {
      turn: { id: 1, role: "assistant", content: "done", tokensUsed: 0, ts: 1, toolCalls: [{ id: "c1", name: "shell-execute", status: "done", iteration: 1, args: { command: "x" }, ...call }] },
      initialOpen: ["i1", "c1"],
    });

  it("renders the exit badge, stdout and collapsible stderr in ChatTurnTimeline", async () => {
    const html = await timelineOf({ result: QA_TEXT });
    expect(html).toContain('data-testid="shell-exit-badge"');
    expect(html).toContain("exit 2");
    expect(stderrBlock(html)).toContain("stderr (1 line)");
    expect(stderrBlock(html)).toContain("ERR_LINE");
    expect(html.replace(stderrBlock(html), "")).toMatch(/<pre[^>]*>OUT_LINE\n<\/pre>/);
    expect(html.replace(stderrBlock(html), "")).not.toContain("ERR_LINE");
    expect(html).not.toContain("[stderr]");
    expect(html).not.toContain("[exit code");
  });

  it("ChatTurnTimeline shows a timeout's note, and says when a cut result lost its exit code", async () => {
    const timedOut = await timelineOf({ result: "(no output)\n\n[note]\nTimed out after 5ms.\n\n[exit code 137]" });
    expect(timedOut).toMatch(/data-testid="shell-note">Timed out after 5ms\./);
    expect(timedOut).toContain("exit 137");
    const cut = await timelineOf({ result: "x".repeat(20), resultTruncated: true });
    expect(cut).toContain("any exit code or stderr was in the missing part");
  });

  it("renders the exit badge, stdout, collapsible stderr and note in TraceFrameCard from the run's events", async () => {
    const event = (type: string, payload: Record<string, unknown>) => ({ ts: 1, agentId: "a", runId: "r", type, payload });
    const observation = "  OUT_LINE\n\n\n[stderr]\nERR_LINE\n\n\n[note]\nTimed out.\n\n[exit code 2]";
    const events = [event("ReasoningStepCompleted", { observation }), event("ReasoningIterationProgress", { iteration: 1, toolsThisStep: ["shell-execute"] })];
    const [frame] = get(createTraceStore(writable({ events } as unknown as RunState)));
    const html = await renderComponent(join(import.meta.dir, "components/TraceFrameCard.svelte"), { frame, expanded: true, onToggle: () => {} });
    expect(html).toContain("exit 2");
    expect(stderrBlock(html)).toContain("ERR_LINE");
    expect(html.replace(stderrBlock(html), "")).toContain("  OUT_LINE");
    expect(html.replace(stderrBlock(html), "")).not.toContain("ERR_LINE");
    expect(html).toMatch(/data-testid="shell-note">Timed out\./);
  });

  it("renders the exit badge, stdout and collapsible stderr in ChatTurnTimeline for failed shell calls too", async () => {
    const html = await timelineOf({ status: "failed", error: QA_TEXT });
    expect(html).toContain('data-testid="shell-exit-badge"');
    expect(html).toContain("exit 2");
    expect(stderrBlock(html)).toContain("stderr (1 line)");
    expect(stderrBlock(html)).toContain("ERR_LINE");
    expect(html.replace(stderrBlock(html), "")).toMatch(/<pre[^>]*>OUT_LINE\n<\/pre>/);
    expect(html.replace(stderrBlock(html), "")).not.toContain("ERR_LINE");
  });

  it("renders exit-code badge on failed shell calls in ReactLoopRows", async () => {
    const calls = loopCallsOf([{ id: "call-1", name: "shell-execute", status: "failed" as const, iteration: 1, args: { command: "x" }, error: QA_TEXT, durationMs: 42 }]);
    const html = await renderComponent(join(import.meta.dir, "components/strategy/ReactLoopRows.svelte"), { loop: reactLoopOf({ steps: [], calls, ended: false }) });
    expect(html).toContain('data-status="failed"');
    expect(html).toContain('data-testid="shell-exit-badge"');
    expect(html).toContain("exit 2");
  });

  it("renders amber exit-code badge and collapsible stderr in TraceFrameCard", async () => {
    const html = await renderComponent(join(import.meta.dir, "components/TraceFrameCard.svelte"), {
      frame: {
        kind: "step",
        iteration: 1,
        thought: "Run command",
        llmThought: "Run command",
        toolsThisStep: ["shell-execute"],
        observation: JSON.stringify({ exitCode: 127, stdout: "", stderr: "command not found" }),
        tokensUsed: 100,
        durationMs: 50,
        ts: Date.now(),
      },
      expanded: true,
      onToggle: () => {},
    });
    expect(html).toContain('data-testid="shell-exit-badge"');
    expect(html).toContain("exit 127");
    expect(html).toContain('data-testid="shell-stderr"');
    expect(html).toContain("stderr (1 line)");
    expect(html).toContain("command not found");
  });
});
