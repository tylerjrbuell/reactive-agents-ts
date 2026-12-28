// Run: bun run repo test packages/reasoning/tests/kernel/hil-r2-evidence-withheld.test.ts
//
// Tier A red-on-cut pin for HIL Round 2: harness:evidence-withheld.
// Reproduces trace 01MAWZ3PQHRJPQ7QN1XWN3MA56.jsonl (cogito:8b|rw-7b|run1, iter 7, seq 1150-1164):
//   requiredTools = ["file-read", "file-write"]
//   toolsUsed     = {"file-read"}
//   batch         = [file-write(processor.ts), file-read(pipeline.ts), shell-execute(bun test)]
//
// Previously gateNativeToolCallsForRequiredTools hit towardMissing.length > 0
// (`file-write`) and refused `file-read(pipeline.ts)` with kind "required-first",
// withholding the exact local evidence the model requested alongside its write.
import { describe, expect, it } from "bun:test";
import { gateNativeToolCallsForRequiredTools } from "../../src/kernel/capabilities/decide/tool-gating.js";

type Call = { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> };

describe("HIL R2 — harness:evidence-withheld (trace 01MAWZ3PQHRJPQ7QN1XWN3MA56)", () => {
  it("admits file-read(pipeline.ts) alongside missing file-write instead of refusing with required-first", () => {
    const batch: readonly Call[] = [
      { id: "c1", name: "file-write", arguments: { path: "processor.ts", content: "export {}" } },
      { id: "c2", name: "file-read", arguments: { path: "pipeline.ts" } },
      { id: "c3", name: "shell-execute", arguments: { command: "bun test" } },
    ];

    const gated = gateNativeToolCallsForRequiredTools(
      batch,
      ["file-read", "file-write"],
      new Set(["file-read"]),
    );

    expect(gated.effective.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(gated.refused.map((r) => ({ id: r.call.id, kind: r.kind }))).toEqual([
      { id: "c3", kind: "required-first" },
    ]);
  });

  it("admits local read-only evidence tools (file-read, recall, find) and relevantTools alongside missing required calls", () => {
    const batch: readonly Call[] = [
      { id: "w1", name: "file-write", arguments: { path: "out.ts", content: "x" } },
      { id: "r1", name: "file-read", arguments: { path: "in.ts" } },
      { id: "rc1", name: "recall", arguments: { key: "_tool_result_1" } },
      { id: "f1", name: "find", arguments: { query: "pipeline" } },
      { id: "sh1", name: "shell-execute", arguments: { command: "bun test" } },
      { id: "h1", name: "http-get", arguments: { url: "https://example.com" } },
    ];

    const gated = gateNativeToolCallsForRequiredTools(
      batch,
      ["file-write"],
      new Set(),
      ["shell-execute"],
    );

    expect(gated.effective.map((c) => c.id)).toEqual(["w1", "r1", "rc1", "f1", "sh1"]);
    expect(gated.refused.map((r) => ({ id: r.call.id, kind: r.kind }))).toEqual([
      { id: "h1", kind: "required-first" },
    ]);
  });

  it("still refuses unrelated optional tools (http-get) with required-first", () => {
    const batch: readonly Call[] = [
      { id: "s1", name: "web-search", arguments: { query: "status" } },
      { id: "h1", name: "http-get", arguments: { url: "https://example.com" } },
    ];

    const gated = gateNativeToolCallsForRequiredTools(
      batch,
      ["web-search", "file-write"],
      new Set(),
    );

    expect(gated.effective.map((c) => c.id)).toEqual(["s1"]);
    expect(gated.refused.map((r) => ({ id: r.call.id, kind: r.kind }))).toEqual([
      { id: "h1", kind: "required-first" },
    ]);
  });

  it("preserves strictDependencyChain blocking of non-missing tools", () => {
    const batch: readonly Call[] = [
      { id: "c1", name: "file-write", arguments: { path: "processor.ts", content: "export {}" } },
      { id: "c2", name: "file-read", arguments: { path: "pipeline.ts" } },
    ];

    const gated = gateNativeToolCallsForRequiredTools(
      batch,
      ["file-read", "file-write"],
      new Set(["file-read"]),
      ["file-read"],
      undefined,
      undefined,
      undefined,
      true,
    );

    expect(gated.effective.map((c) => c.id)).toEqual(["c1"]);
    expect(gated.refused.map((r) => ({ id: r.call.id, kind: r.kind }))).toEqual([
      { id: "c2", kind: "required-first" },
    ]);
  });
});
