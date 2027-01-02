import { describe, it, expect, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, type AssemblyInput } from "../project.js";
import { EventLog, type AgentEvent } from "../event-log.js";
import { ResultStore } from "../result-store.js";
import { resolveCapability } from "../capability.js";
import { resolveHarnessConfig, type HarnessConfig } from "../../harness-config.js";
import { headTailPreview, spillObservation, type SpillTarget } from "../observation-spill.js";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "obs-spill-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// `spillObservation` serves the session projector (a long chat's older turns).
describe("spillObservation", () => {
  const raw = `r0 ${"x".repeat(4500)}`;
  const spill = (target?: SpillTarget, text = raw, previewChars = 300) =>
    spillObservation({ raw: text, toolName: "web-search", obsSeq: 0, header: "[header]", previewChars, ...(target ? { target } : {}) });

  it("writes the result, previews head+tail with path/chars/bytes and reports the file", () => {
    const base = tmp();
    const out = spill({ runId: "run-1", baseDir: base });
    expect(readFileSync(join(base, ".rax/runs/run-1/obs/0.txt"), "utf8")).toBe(raw);
    expect(out.content).toContain("restore: .rax/runs/run-1/obs/0.txt; 4503 chars / 4503 bytes");
    expect(out.content).toContain("chars elided");
    expect(out.content).toMatch(/do not guess|fabricate/i);
    expect(out.content.length).toBeLessThan(1000);
    expect(out.spill).toEqual({ obsSeq: 0, toolName: "web-search", path: ".rax/runs/run-1/obs/0.txt", bytes: 4503, chars: 4503, previewChars: 300 });
    expect(spill({ runId: "run-1", baseDir: base })).toEqual(out);
  });

  it("falls back to a preview with no path claim when there is no run id", () => {
    const out = spill();
    expect(out.content).toContain("chars elided");
    expect(out.content).toContain("not stored");
    expect(out.content).not.toContain("restore:");
    expect(out.spill).toBeUndefined();
  });

  it("falls back without a path claim when the base directory is unwritable", () => {
    const blocker = join(tmp(), "blocked");
    writeFileSync(blocker, "a file, not a directory");
    const out = spill({ runId: "r", baseDir: blocker });
    expect(out.content).not.toContain("restore:");
    expect(out.content).toContain("not stored");
    expect(out.spill).toBeUndefined();
  });

  it("rejects a run id that is not a safe path segment", () => {
    const base = tmp();
    const out = spill({ runId: "../evil", baseDir: base });
    expect(out.content).not.toContain("restore:");
    expect(existsSync(join(base, "..", "evil"))).toBe(false);
  });

  it("keeps multibyte text valid and counts bytes, not chars", () => {
    const base = tmp();
    const body = "é日本語😀\n".repeat(600);
    const out = spill({ runId: "r", baseDir: base }, body, 30);
    expect(out.content).not.toContain("\ufffd");
    expect(out.spill!.bytes).toBeGreaterThan(out.spill!.chars);
    expect(readFileSync(join(base, out.spill!.path), "utf8")).toBe(body);
  });
});

describe("observationMasking is accepted and has no effect", () => {
  /** Thread of `n` web-search results, each as the act step wrote it. */
  const texts = (n: number, harness: HarnessConfig): string[] => {
    const store = new ResultStore();
    const events: AgentEvent[] = [{ kind: "goal", text: "do the task" }];
    for (let i = 0; i < n; i++) {
      const text = `r${i} ${"x".repeat(4500)}`;
      store.putWithRef(`_tool_result_${i}`, "web-search", text);
      events.push({ kind: "tool_called", tool: "web-search", callId: `c${i}`, args: {} });
      events.push({ kind: "tool_result", callId: `c${i}`, ref: `_tool_result_${i}`, shape: "string", text });
    }
    const input: AssemblyInput = {
      log: new EventLog(events),
      capability: resolveCapability({ window: 200_000, outputBudget: 4000, dialect: "native-fc", tier: "mid" }),
      store,
      persona: { system: "P" },
      tools: { schemas: [] },
      harness: resolveHarnessConfig(harness),
    };
    return project(input).request.messages.flatMap((m) => (m.role === "tool_result" && typeof m.content === "string" ? [m.content] : []));
  };

  it("no old result is rewritten, even with the most eager setting", () => {
    const eager = { observationMasking: { enabled: true, cadence: "immediate", keepRecentToolResults: 1, minCharsToMask: 1, spillover: { enabled: true } } } as const;
    for (const harness of [{}, eager]) {
      const long = texts(12, harness);
      expect(long.every((t, i) => t === `r${i} ${"x".repeat(4500)}`)).toBe(true);
      expect(texts(6, harness)).toEqual(long.slice(0, 6));
    }
  });
});

describe("headTailPreview", () => {
  it("never splits a surrogate pair at either cut", () => {
    const text = "😀".repeat(50);
    const { head, tail } = headTailPreview(text, 5);
    expect(Array.from(head)).toHaveLength(5);
    expect(Array.from(tail)).toHaveLength(5);
    expect(head).not.toMatch(/[\ud800-\udbff]$/);
    expect(tail).not.toMatch(/^[\udc00-\udfff]/);
  });

  it("cuts head and tail at line boundaries when one is near", () => {
    const text = Array.from({ length: 100 }, (_, n) => `line-${String(n).padStart(3, "0")}`).join("\n");
    const { head, tail, elided } = headTailPreview(text, 40);
    expect(head.endsWith("\n")).toBe(true);
    expect(tail.startsWith("line-")).toBe(true);
    expect(tail.endsWith("line-099")).toBe(true);
    expect(elided).toBe(text.length - head.length - tail.length);
  });

  it("returns short text whole", () => {
    expect(headTailPreview("short", 300)).toEqual({ head: "short", tail: "", elided: 0 });
  });
});
