import { describe, it, expect, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project, type AssemblyInput } from "../project.js";
import { EventLog, type AgentEvent } from "../event-log.js";
import { ResultStore } from "../result-store.js";
import { resolveCapability } from "../capability.js";
import { resolveHarnessConfig, type ObservationMaskingConfig } from "../../harness-config.js";
import { headTailPreview } from "../observation-spill.js";
import { recordObservationSpillover } from "../../kernel/ledger/emit.js";
import { entriesOfKind } from "../../kernel/ledger/run-ledger.js";

const cap = resolveCapability({ window: 200000, outputBudget: 4000, dialect: "native-fc", tier: "mid" });
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "obs-spill-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Thread of `n` web-search results; result i holds `body(i)`. */
function input(
  n: number,
  masking: ObservationMaskingConfig,
  spillover?: { runId: string; baseDir: string },
  body: (i: number) => string = (i) => `r${i} ${"x".repeat(4500)}`,
): AssemblyInput {
  const store = new ResultStore();
  const events: AgentEvent[] = [{ kind: "goal", text: "do the task" }];
  for (let i = 0; i < n; i++) {
    const ref = `_tool_result_${i}`;
    store.putWithRef(ref, "web-search", body(i));
    events.push({ kind: "tool_called", tool: "web-search", callId: `c${i}`, args: {} });
    events.push({ kind: "tool_result", callId: `c${i}`, ref, shape: "string" });
  }
  return {
    log: new EventLog(events),
    capability: cap,
    store,
    persona: { system: "P" },
    tools: { schemas: [] },
    harness: resolveHarnessConfig({ observationMasking: masking }),
    ...(spillover !== undefined ? { spillover } : {}),
  };
}

const texts = (i: AssemblyInput): string[] =>
  project(i).request.messages.flatMap((m) => (m.role === "tool_result" && typeof m.content === "string" ? [m.content] : []));

const SPILL = { enabled: true } as const;
const IMMEDIATE_SPILL: ObservationMaskingConfig = { enabled: true, cadence: "immediate", spillover: SPILL };

describe("observationMasking spillover", () => {
  it("writes the aged result, previews head+tail with path/chars/bytes and records the trace", () => {
    const base = tmp();
    const i = input(6, IMMEDIATE_SPILL, { runId: "run-1", baseDir: base });
    const out = texts(i);
    const full = `r0 ${"x".repeat(4500)}`;
    const file = join(base, ".rax/runs/run-1/obs/0.txt");
    expect(readFileSync(file, "utf8")).toBe(full);
    expect(out[0]).toContain("restore: .rax/runs/run-1/obs/0.txt; 4503 chars / 4503 bytes");
    expect(out[0]).toContain("chars elided");
    expect(out[0]!.startsWith("[observation masked: web-search returned 4503 chars")).toBe(true);
    expect(out[0]!.length).toBeLessThan(1000);
    expect(out[1]).toContain("obs/1.txt");
    for (const t of out.slice(4)) expect(t).toMatch(/^r\d x{4500}$/); // newest two stay verbatim
    expect(out[4]).toBe(`r4 ${"x".repeat(4500)}`);
    const p = project(i);
    expect(p.trace.spills?.map((s) => s.obsSeq)).toEqual([0, 1, 2, 3]);
    expect(p.trace.spills?.[0]).toMatchObject({ toolName: "web-search", path: ".rax/runs/run-1/obs/0.txt", bytes: 4503, chars: 4503, previewChars: 300 });
    expect(p.trace.messages.filter((m) => m.projection === "masked")).toHaveLength(4);
  });

  it("is idempotent across passes (same files, same inline text)", () => {
    const base = tmp();
    const i = input(6, IMMEDIATE_SPILL, { runId: "r", baseDir: base });
    const a = texts(i);
    const file = join(base, ".rax/runs/r/obs/0.txt");
    writeFileSync(file, readFileSync(file, "utf8"));
    expect(texts(i)).toEqual(a);
  });

  it("records one ledger entry per path, de-duped across passes", () => {
    const i = input(6, IMMEDIATE_SPILL, { runId: "r", baseDir: tmp() });
    const spills = project(i).trace.spills!;
    const once = recordObservationSpillover(undefined, spills, 3);
    const twice = recordObservationSpillover(once, spills, 4);
    expect(twice).toBe(once);
    expect(entriesOfKind(once, "observation-spillover")).toHaveLength(4);
    expect(entriesOfKind(once, "observation-spillover")[0]).toMatchObject({
      kind: "observation-spillover", obsSeq: 0, toolName: "web-search", path: ".rax/runs/r/obs/0.txt", bytes: 4503, chars: 4503, previewChars: 300,
    });
    expect(recordObservationSpillover(undefined, [], 1)).toEqual([]);
  });

  it("falls back to a preview with no path claim when there is no run id", () => {
    const i = input(6, IMMEDIATE_SPILL);
    const out = texts(i);
    expect(out[0]).toContain("chars elided");
    expect(out[0]).toContain("not stored");
    expect(out[0]).not.toContain("restore:");
    expect(project(i).trace.spills).toBeUndefined();
  });

  it("falls back without a path claim when the base directory is unwritable", () => {
    const base = tmp();
    const blocker = join(base, "blocked");
    writeFileSync(blocker, "a file, not a directory");
    const i = input(6, IMMEDIATE_SPILL, { runId: "r", baseDir: blocker });
    const p = project(i);
    const out = texts(i);
    expect(out[0]).not.toContain("restore:");
    expect(out[0]).toContain("not stored");
    expect(p.trace.spills).toBeUndefined();
  });

  it("rejects a run id that is not a safe path segment", () => {
    const base = tmp();
    const out = texts(input(6, IMMEDIATE_SPILL, { runId: "../evil", baseDir: base }));
    expect(out[0]).not.toContain("restore:");
    expect(existsSync(join(base, "..", "evil"))).toBe(false);
  });

  it("keeps the one-line mask at or under spillover.minChars and honors custom sizes", () => {
    const base = tmp();
    const small = input(6, { enabled: true, cadence: "immediate", spillover: { enabled: true, minChars: 5000 } }, { runId: "r", baseDir: base });
    expect(texts(small)[0]).toMatch(/^\[observation masked: web-search returned \d+ chars \/ 1 lines; ref _tool_result_0\]$/);
    expect(existsSync(join(base, ".rax"))).toBe(false);
    const custom = input(6, { enabled: true, cadence: "immediate", spillover: { enabled: true, minChars: 100, previewChars: 20 } }, { runId: "r", baseDir: base });
    expect(texts(custom)[0]!.length).toBeLessThan(400);
    expect(project(custom).trace.spills?.[0]?.previewChars).toBe(20);
  });

  it("spillover enabled:false behaves as the plain mask", () => {
    const off = input(10, { enabled: true, spillover: { enabled: false } }, { runId: "r", baseDir: tmp() });
    const plain = input(10, { enabled: true });
    expect(JSON.stringify(project(off).request)).toBe(JSON.stringify(project(plain).request));
  });

  it("default config (no cadence, no spillover) projects as pressure-gated batched masking with keep 2", () => {
    const pressureCap = resolveCapability({ window: 8192, outputBudget: 1024, dialect: "native-fc", tier: "mid" });
    const a = { ...input(11, { enabled: true }), capability: pressureCap };
    const b = { ...input(11, { enabled: true, cadence: "batched", batchStride: 2, keepRecentToolResults: 2 }), capability: pressureCap };
    expect(JSON.stringify(project(a))).toBe(JSON.stringify(project(b)));
    expect(project(a).trace.spills).toBeUndefined();
    expect(project(a).trace.messages.filter((m) => m.projection === "masked").length).toBeGreaterThanOrEqual(6);
  });
});

describe("observationMasking batched cadence", () => {
  const batched: ObservationMaskingConfig = { enabled: true, cadence: "batched", batchStride: 4, keepRecentToolResults: 4 };

  it("leaves the older prefix byte-identical between coarse pressure sweeps and grows it at the next threshold", () => {
    const base = tmp();
    // 16K window: 55% ≈ 9011 tok. Each 4500-char result ≈ 1125 tok -> crosses 55% at n=8 (4 masked, 4 kept),
    // stays below 55% for n=9..11 (byte-identical!), crosses 55% again at n=12 (8 masked, 4 kept).
    const cap16k = resolveCapability({ window: 16384, outputBudget: 2048, dialect: "native-fc", tier: "mid" });
    const at = (n: number) => texts({ ...input(n, { ...batched, spillover: SPILL }, { runId: "r", baseDir: base }), capability: cap16k });
    const prefixOf = (n: number, k: number) => at(n).slice(0, k);
    expect(at(7).every((t) => t.startsWith("r"))).toBe(true); // below 55% pressure: nothing masked
    const p8 = prefixOf(8, 4);
    expect(p8.every((t) => t.includes("restore:"))).toBe(true);
    for (const n of [9, 10, 11]) expect(prefixOf(n, 4)).toEqual(p8);
    expect(at(9).slice(4).every((t) => t.startsWith("r"))).toBe(true);
    const p12 = prefixOf(12, 8);
    expect(p12.slice(0, 4)).toEqual(p8);
    expect(p12.every((t) => t.includes("restore:"))).toBe(true);
    expect(existsSync(join(base, ".rax/runs/r/obs/7.txt"))).toBe(true);
  });

  it("immediate cadence grows the masked set every pass", () => {
    const base = tmp();
    const count = (n: number) => texts(input(n, IMMEDIATE_SPILL, { runId: "r", baseDir: base })).filter((t) => t.includes("restore:")).length;
    expect([count(3), count(4), count(5)]).toEqual([1, 2, 3]);
  });

  it("resolves defaults and clamps the stride to a whole number >= 1", () => {
    const h = (c?: ObservationMaskingConfig) => resolveHarnessConfig({ observationMasking: c }).observationMasking!;
    expect(h(undefined)).toMatchObject({ enabled: true, cadence: "batched", batchStride: 2, keepRecentToolResults: 2, minCharsToMask: 1500 });
    expect(h({ enabled: true })).toMatchObject({ cadence: "batched", batchStride: 2 });
    expect(h({ enabled: true })).not.toHaveProperty("spillover");
    expect(h({ enabled: true, batchStride: 0 }).batchStride).toBe(1);
    expect(h({ enabled: true, batchStride: 2.9 }).batchStride).toBe(2);
    expect(h({ enabled: true, spillover: { enabled: true } }).spillover).toEqual({ enabled: true, minChars: 2000, previewChars: 300 });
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

  it("keeps multibyte text valid and counts bytes, not chars, in the ledger facts", () => {
    const base = tmp();
    const body = (i: number) => `é${i}日本語😀\n`.repeat(600);
    const i = input(6, { enabled: true, cadence: "immediate", spillover: { enabled: true, minChars: 100, previewChars: 30 } }, { runId: "r", baseDir: base }, body);
    const out = texts(i)[0]!;
    expect(out).not.toContain("\ufffd");
    const spill = project(i).trace.spills![0]!;
    expect(spill.bytes).toBeGreaterThan(spill.chars);
    expect(readFileSync(join(base, spill.path), "utf8")).toBe(body(0));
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
