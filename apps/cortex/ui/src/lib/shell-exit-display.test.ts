import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { nonZeroShellExitOf, parseShellResult, stderrSummaryLabel } from "./shell-exit-display.js";
import { renderComponent } from "./components/kit/test-render.js";

describe("shell-exit-display", () => {
  it("parses structured { exitCode, stdout, stderr } JSON for shell-execute", () => {
    const raw = JSON.stringify({ exitCode: 127, stdout: "", stderr: "sh: 1: foobar: not found\n" });
    const parsed = parseShellResult("shell-execute", raw);
    expect(parsed).toEqual({
      exitCode: 127,
      nonZero: true,
      stdout: "",
      stderr: "sh: 1: foobar: not found\n",
      badgeLabel: "exit 127",
    });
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

  it("parses the kernel `[exit code N]` tag and its `:`/`=` variants", () => {
    const tail = (tag: string) => `line one\nline two\n\n${tag}`;
    expect(parseShellResult("shell-execute", tail("[exit code 1]"))?.exitCode).toBe(1);
    expect(parseShellResult("shell-execute", tail("[exit code 1]"))?.badgeLabel).toBe("exit 1");
    expect(parseShellResult("shell-execute", tail("[exit code: 1]"))?.exitCode).toBe(1);
    expect(parseShellResult("shell-execute", tail("[exit code=1]"))?.exitCode).toBe(1);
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
    const html = await renderComponent(join(import.meta.dir, "components/strategy/ReactLoopRows.svelte"), {
      loop: {
        rows: [
          {
            iteration: 1,
            n: 1,
            current: false,
            thought: "Checking test suite",
            actions: [
              {
                id: "call-1",
                name: "shell-execute",
                shortName: "shell-execute",
                status: "done",
                args: 'command="false"',
                observation: '{"exitCode":1,"stdout":"","stderr":"failed"}',
                durationMs: 42,
              },
            ],
          },
        ],
      },
    });
    expect(html).toContain('data-status="warn"');
    expect(html).toContain('data-testid="shell-exit-badge"');
    expect(html).toContain("exit 1");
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
