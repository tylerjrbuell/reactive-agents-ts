// Run: bun run repo test packages/reasoning/tests/kernel/observation-fidelity-r1.test.ts
//
// HIL R1 Tier A regression pins: observation fidelity, structured envelope
// unwrapping, bounded-read pass-through, plain-text preview preservation,
// monotone CONTEXT_PROFILES tier caps, and observation_fidelity activity signal.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { EventBus, EventBusLive, TIER_TOOL_RESULT_PRESERVE } from "@reactive-agents/core";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import { compressToolResult } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { executeNativeToolCall } from "../../src/kernel/capabilities/act/tool-execution.js";
import type { ToolServiceInstance } from "../../src/kernel/state/kernel-state.js";

function buildRealisticTsFile(lineCount: number): string {
  const lines: string[] = [];
  for (let i = 1; i <= lineCount; i++) {
    const num = String(i).padStart(6);
    const body =
      i === 1
        ? `import { Effect } from "effect"; // ts-line-marker-${i}`
        : `export const fn_${i} = (s: string) => s.trim(); // ts-line-marker-${i}`;
    lines.push(`${num}\t${body}`);
  }
  return lines.join("\n");
}

function makeMockToolService(results: Record<string, unknown>): ToolServiceInstance {
  return {
    execute: (input) =>
      Effect.succeed({
        success: true,
        result: results[input.toolName],
      }),
    getTool: () => Effect.succeed({ parameters: [] }),
    listTools: () => Effect.succeed([]),
  };
}

describe("HIL R1: observation fidelity & monotone tier caps", () => {
  describe("Pin 1: file-read structured envelope unwrap & bounded-read pass-through", () => {
    it("file-read({ offset: 1, limit: 155 }) delivers >=80% lines intact with zero Type: Object( on mid/large/frontier", () => {
      const content = buildRealisticTsFile(155);
      // Realistic 155-line file (~13KB) exceeds local (3000) and mid (6000) char caps,
      // while staying within the bounded-read pass-through limit (<=250 lines, <=16000 chars).
      expect(content.length).toBeGreaterThan(6000);
      expect(content.length).toBeLessThanOrEqual(16_000);

      const envelope = JSON.stringify({
        content,
        startLine: 1,
        endLine: 155,
        totalLines: 155,
        continues: false,
        path: "/repo/packages/core/src/example.ts",
      });

      for (const tier of ["mid", "large", "frontier"] as const) {
        const profile = CONTEXT_PROFILES[tier];
        const res = compressToolResult(
          envelope,
          "file-read",
          profile.toolResultMaxChars,
          profile.toolResultPreviewItems,
        );

        expect(res.content, `${tier} must not crush envelope to Type: Object(`).not.toContain("Type: Object(");
        expect(res.content.startsWith('{"content":'), `${tier} must unwrap raw JSON envelope`).toBe(false);
        const firstLine = res.content.split("\n")[0] ?? "";
        expect(firstLine, `${tier} 1-line header should name path and line range`).toContain("/repo/packages/core/src/example.ts");
        expect(firstLine).toContain("1-155");

        let intact = 0;
        for (let i = 1; i <= 155; i++) {
          if (res.content.includes(`ts-line-marker-${i}`)) intact++;
        }
        expect(intact, `${tier} intact lines`).toBeGreaterThanOrEqual(Math.ceil(155 * 0.8));
      }
    });

    it("unwraps non-range file-read { content, path, note } envelope cleanly", () => {
      const content = buildRealisticTsFile(40);
      const envelope = JSON.stringify({
        content,
        path: "/repo/packages/core/src/noted.ts",
        note: "healed relative path",
      });
      const res = compressToolResult(envelope, "file-read", 6000, 40);
      expect(res.content).not.toContain("Type: Object(");
      expect(res.content.startsWith('{"content":')).toBe(false);
      const firstLine = res.content.split("\n")[0] ?? "";
      expect(firstLine).toContain("/repo/packages/core/src/noted.ts");
      expect(firstLine).toContain("healed relative path");
      expect(res.content).toContain("ts-line-marker-1");
      expect(res.content).toContain("ts-line-marker-40");
    });

    it("unwraps oversized file-read range (>250 lines) as plain text preview instead of Type: Object(", () => {
      const content = buildRealisticTsFile(300);
      const envelope = JSON.stringify({
        content,
        startLine: 1,
        endLine: 300,
        totalLines: 500,
        continues: true,
        nextOffset: 301,
        path: "/repo/packages/core/src/big.ts",
      });
      const res = compressToolResult(envelope, "file-read", 3000, 20);
      expect(res.content).not.toContain("Type: Object(");
      const firstLine = res.content.split("\n")[0] ?? "";
      expect(firstLine).toContain("/repo/packages/core/src/big.ts");
      expect(firstLine).toContain("1-300");
      expect(firstLine).toContain("nextOffset=301");
      expect(res.content).toContain("ts-line-marker-1");
      expect(res.stored).toBeDefined();
      // Stored value is unwrapped content so line-based recall works.
      expect(res.stored?.value.startsWith('{"content":')).toBe(false);
    });
  });

  describe("Pin 2: grep and list-directory envelopes unwrap with 1-line header + content", () => {
    it("unwraps grep { matches, totalMatches, filesScanned, truncated } cleanly", () => {
      const matches = Array.from({ length: 25 }, (_, i) => ({
        file: `src/mod-${i}.ts`,
        line: i + 10,
        text: `export function handler_${i}() { return ${i}; }`,
      }));
      const envelope = JSON.stringify({
        matches,
        totalMatches: 25,
        filesScanned: 42,
        truncated: false,
      });

      const res = compressToolResult(envelope, "grep", 6000, 40);
      expect(res.content).not.toContain("Type: Object(");
      expect(res.content.startsWith('{"matches":')).toBe(false);
      const lines = res.content.split("\n");
      expect(lines[0]).toContain("25 matches");
      expect(lines[0]).toContain("42 files");
      expect(res.content).toContain("src/mod-0.ts:10: export function handler_0()");
      expect(res.content).toContain("src/mod-24.ts:34: export function handler_24()");
    });

    it("unwraps list-directory { root, path, entries, note? } cleanly", () => {
      const entries = [
        { name: "capabilities", type: "dir" },
        { name: "loop", type: "dir" },
        ...Array.from({ length: 20 }, (_, i) => ({
          name: `file-${i}.ts`,
          type: "file",
          bytes: 1000 + i * 50,
        })),
      ];
      const envelope = JSON.stringify({
        root: "/repo",
        path: "/repo/packages/reasoning/src/kernel",
        entries,
        note: "resolved relative path",
      });

      const res = compressToolResult(envelope, "list-directory", 6000, 40);
      expect(res.content).not.toContain("Type: Object(");
      expect(res.content.startsWith('{"root":')).toBe(false);
      const lines = res.content.split("\n");
      expect(lines[0]).toContain("/repo/packages/reasoning/src/kernel");
      expect(lines[0]).toContain("22 entries");
      expect(lines[0]).toContain("resolved relative path");
      expect(res.content).toContain("capabilities/");
      expect(res.content).toContain("file-0.ts");
      expect(res.content).toContain("file-19.ts");
    });
  });

  describe("Pin 3: plain-text preview preserves lines 1-75 on --flags and clips at 300 chars", () => {
    it("preserves lines 1-75 of a 100-line Markdown doc with --json/--state/--limit/--events and clips lines at 300 chars", () => {
      const longLine240 = `LINE_240_START_${"a".repeat(210)}_LINE_240_END`;
      const longLine350 = `LINE_350_START_${"b".repeat(320)}_LINE_350_END`;
      expect(longLine240.length).toBeGreaterThan(200);
      expect(longLine240.length).toBeLessThanOrEqual(300);
      expect(longLine350.length).toBeGreaterThan(300);

      const mdLines: string[] = [];
      for (let i = 1; i <= 100; i++) {
        if (i === 10) {
          mdLines.push(longLine240);
        } else if (i === 11) {
          mdLines.push(longLine350);
        } else if (i === 76) {
          mdLines.push("Run `gh issue list --json number,title --state open --limit 50 --events` to inspect.");
        } else {
          mdLines.push(`## Section ${i}: markdown-doc-line-${i} documenting architecture and usage`);
        }
      }
      const doc = mdLines.join("\n");

      const res = compressToolResult(doc, "file-read", 1500, 80);
      expect(res.content).not.toContain("decorative/banner");
      for (let i = 1; i <= 75; i++) {
        if (i === 10 || i === 11) continue;
        expect(res.content, `line ${i} must be preserved`).toContain(`markdown-doc-line-${i}`);
      }
      // 240-char line must survive intact (not clipped at 120)
      expect(res.content).toContain("LINE_240_END");
      // 350-char line must be clipped at 300 chars + ellipsis (not 120, not full 350)
      expect(res.content).not.toContain("LINE_350_END");
      const clippedLine = res.content.split("\n").find((l) => l.startsWith("LINE_350_START_"));
      expect(clippedLine).toBeDefined();
      expect(clippedLine!.length).toBe(301); // 300 chars + "…"
    });

    it("preserves lines 1-75 of gh issue list output containing --json/--state/--limit/--events", () => {
      const ghLines: string[] = [];
      for (let i = 1; i <= 90; i++) {
        if (i === 76) {
          ghLines.push(`#${100 + i}\tOPEN\tCLI flags --json --state --limit --events parser issue`);
        } else {
          ghLines.push(`#${100 + i}\tOPEN\tIssue item ${i}: gh-row-marker-${i} with description text`);
        }
      }
      const output = ghLines.join("\n");

      const res = compressToolResult(output, "shell-execute", 1500, 80);
      expect(res.content).not.toContain("decorative/banner");
      for (let i = 1; i <= 75; i++) {
        expect(res.content, `gh row ${i} must be preserved`).toContain(`gh-row-marker-${i}`);
      }
    });
  });

  describe("Pin 4: CONTEXT_PROFILES monotone non-decreasing tier caps", () => {
    it("enforces local(3000,20) <= mid(6000,40) <= large(12000,80) <= frontier(20000,120) in lockstep with core and capability", () => {
      const expected = {
        local: { chars: 3000, items: 20 },
        mid: { chars: 6000, items: 40 },
        large: { chars: 12000, items: 80 },
        frontier: { chars: 20000, items: 120 },
      } as const;
      const tiers = ["local", "mid", "large", "frontier"] as const;

      for (const tier of tiers) {
        expect(CONTEXT_PROFILES[tier].toolResultMaxChars).toBe(expected[tier].chars);
        expect(CONTEXT_PROFILES[tier].toolResultPreviewItems).toBe(expected[tier].items);
        expect(TIER_TOOL_RESULT_PRESERVE[tier]).toBe(expected[tier].chars);
        const cap = resolveCapability({ window: 32768, outputBudget: 2000, dialect: "native-fc", tier });
        expect(cap.toolResultPreserveBudget).toBe(expected[tier].chars);
      }

      for (let i = 1; i < tiers.length; i++) {
        const prev = CONTEXT_PROFILES[tiers[i - 1]!];
        const curr = CONTEXT_PROFILES[tiers[i]!];
        expect(curr.toolResultMaxChars).toBeGreaterThanOrEqual(prev.toolResultMaxChars);
        expect(curr.toolResultPreviewItems).toBeGreaterThanOrEqual(prev.toolResultPreviewItems);
      }
    });
  });

  describe("Pin 5: GuardFiredEmitted observation_fidelity pass@<cause> activity signal", () => {
    it("emits observation_fidelity pass for bounded-read-passthrough, envelope-unwrapped, and tier-budget-preserved", async () => {
      const content155 = buildRealisticTsFile(155);
      const toolService = makeMockToolService({
        "file-read": {
          content: content155,
          startLine: 1,
          endLine: 155,
          totalLines: 155,
          continues: false,
          path: "/repo/src/sample.ts",
        },
        grep: {
          matches: [{ file: "src/a.ts", line: 3, text: "const x = 1;" }],
          totalMatches: 1,
          filesScanned: 10,
          truncated: false,
        },
        "custom-fetch": "x".repeat(2500),
        "small-tool": "short ok",
      });

      const recorded: Array<{
        guard: string;
        outcome: string;
        reason: string;
        taskId: string;
        iteration: number;
        metadata?: Record<string, unknown>;
      }> = [];

      const program = Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("GuardFiredEmitted", (ev) =>
          Effect.sync(() => {
            recorded.push({
              guard: ev.guard,
              outcome: ev.outcome,
              reason: ev.reason,
              taskId: ev.taskId,
              iteration: ev.iteration,
              metadata: ev.metadata,
            });
          }),
        );

        const midProfile = CONTEXT_PROFILES.mid;
        const baseConfig = {
          compression: {
            budget: midProfile.toolResultMaxChars,
            previewItems: midProfile.toolResultPreviewItems,
            autoStore: true,
            codeTransform: false,
          },
          profile: midProfile,
          scratchpad: new Map<string, string>(),
          taskId: "task-r1",
          iteration: 2,
        };

        // 1) bounded-read-passthrough
        yield* executeNativeToolCall(
          toolService,
          { id: "c1", name: "file-read", arguments: { path: "/repo/src/sample.ts", offset: 1, limit: 155 } },
          "agent-1",
          "sess-1",
          baseConfig,
        );

        // 2) envelope-unwrapped
        yield* executeNativeToolCall(
          toolService,
          { id: "c2", name: "grep", arguments: { pattern: "const x" } },
          "agent-1",
          "sess-1",
          baseConfig,
        );

        // 3) tier-budget-preserved (>1200 chars, <= mid 6000 chars)
        yield* executeNativeToolCall(
          toolService,
          { id: "c3", name: "custom-fetch", arguments: {} },
          "agent-1",
          "sess-1",
          baseConfig,
        );

        // 4) small plain result (<=1200 chars) should NOT emit observation_fidelity
        yield* executeNativeToolCall(
          toolService,
          { id: "c4", name: "small-tool", arguments: {} },
          "agent-1",
          "sess-1",
          baseConfig,
        );
      }).pipe(Effect.provide(EventBusLive));

      await Effect.runPromise(program);

      const fidelityEvents = recorded.filter((e) => e.guard === "observation_fidelity");
      expect(fidelityEvents).toHaveLength(3);
      for (const ev of fidelityEvents) {
        expect(ev.outcome).toBe("pass");
        expect(ev.taskId).toBe("task-r1");
        expect(ev.iteration).toBe(2);
        expect(ev.reason.length).toBeGreaterThan(0);
      }
      expect(fidelityEvents.map((e) => e.metadata?.cause)).toEqual([
        "bounded-read-passthrough",
        "envelope-unwrapped",
        "tier-budget-preserved",
      ]);
    });
  });
});
