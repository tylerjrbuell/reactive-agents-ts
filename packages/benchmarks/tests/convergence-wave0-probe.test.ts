/**
 * Wave 0 SDK probe: pins the instrument, not the harness. Stability of the system
 * prefix and tool list is RECORDED by the probe (a finding either way), never asserted
 * here. Asserted: iteration count and schema, the measurement arithmetic on a
 * hand-built request, determinism of a repeated run, and the merge rules.
 */
import { describe, expect, it } from "bun:test";
import type { CompletionRequest } from "@reactive-agents/llm-provider";
import {
  ITERATIONS,
  SDK_ARMS,
  armFrom,
  canonicalJson,
  combine,
  iterationOf,
  measureSdkArm,
  parseArmsFile,
  renderMarkdown,
  type ArmRecord,
} from "../src/convergence-wave0-probe";

const ITERATION_KEYS = [
  "iter",
  "systemHash",
  "systemPrefixChars",
  "systemPrefixTokensEst",
  "toolSchemaChars",
  "toolSchemaTokensEst",
  "toolsHash",
  "visibleToolNames",
  "volatileTailChars",
  "volatileTailTokensEst",
];

const request = (over: Partial<CompletionRequest>): CompletionRequest =>
  ({ messages: [{ role: "user", content: "hi" }], ...over }) as CompletionRequest;

describe("wave 0 SDK probe: measurement arithmetic", () => {
  it("measures a hand-built request: chars, ceil(chars/4) estimates, tail after the last assistant message", () => {
    const tools = [{ name: "a", description: "d", inputSchema: { type: "object" } }];
    const r = iterationOf(
      2,
      request({
        systemPrompt: "x".repeat(10),
        tools,
        messages: [
          { role: "user", content: "task" },
          { role: "assistant", content: "thinking" },
          { role: "user", content: "tail" },
        ],
      }),
    );
    expect(r.iter).toBe(2);
    expect(r.visibleToolNames).toEqual(["a"]);
    expect(r.systemPrefixChars).toBe(10);
    expect(r.systemPrefixTokensEst).toBe(3);
    expect(r.toolSchemaChars).toBe(JSON.stringify(tools).length);
    expect(r.toolSchemaTokensEst).toBe(Math.ceil(JSON.stringify(tools).length / 4));
    expect(r.volatileTailChars).toBe(JSON.stringify([{ role: "user", content: "tail" }]).length);
    expect(r.systemHash).toMatch(/^[0-9a-f]{12}$/);
    expect(r.toolsHash).toMatch(/^[0-9a-f]{12}$/);
  });

  it("toolsHash ignores object key order but not tool order", () => {
    const a = { name: "a", description: "d" };
    const b = { name: "b", description: "d" };
    const hash = (tools: object[]): string => iterationOf(0, request({ tools: tools as never })).toolsHash;
    expect(hash([a, b])).toBe(hash([{ description: "d", name: "a" }, b]));
    expect(hash([a, b])).not.toBe(hash([b, a]));
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
  });

  it("armFrom records stability as booleans, from the hashes", () => {
    const same = armFrom("t", "cfg", [request({ systemPrompt: "s" }), request({ systemPrompt: "s" }), request({ systemPrompt: "s" })]);
    expect(same).toMatchObject({ prefixStable: true, toolsStable: true });
    const churn = armFrom("t", "cfg", [request({ systemPrompt: "s" }), request({ systemPrompt: "s2" }), request({ systemPrompt: "s" })]);
    expect(churn).toMatchObject({ prefixStable: false, toolsStable: true });
  });
});

describe("wave 0 SDK probe: arms on the test provider (zero token)", () => {
  it(
    "every arm yields three iterations with the full schema; a repeat run reproduces the hashes",
    async () => {
      const first: ArmRecord[] = [];
      for (const spec of SDK_ARMS) first.push(await measureSdkArm(spec));
      for (const arm of first) {
        expect(arm.iterations).toHaveLength(ITERATIONS);
        for (const it of arm.iterations) expect(Object.keys(it).sort()).toEqual(ITERATION_KEYS);
        expect(typeof arm.prefixStable).toBe("boolean");
        expect(typeof arm.toolsStable).toBe("boolean");
      }
      const byName = Object.fromEntries(first.map((a) => [a.arm, a]));
      expect(byName["sdk-builtins-file"]!.iterations[0]!.visibleToolNames.length).toBeGreaterThan(0);

      const again = await measureSdkArm(SDK_ARMS[1]);
      expect(again.iterations.map((i) => [i.systemHash, i.toolsHash])).toEqual(
        byName["sdk-builtins-file"]!.iterations.map((i) => [i.systemHash, i.toolsHash]),
      );
    },
    60_000,
  );
});

describe("wave 0 SDK probe: merge", () => {
  const arm = (name: string): ArmRecord => ({ arm: name, configNote: "c", iterations: [], prefixStable: true, toolsStable: true });

  it("parseArmsFile accepts { arms } and a bare array, and rejects anything else", () => {
    expect(parseArmsFile(JSON.stringify({ arms: [arm("a")] }), "f")).toHaveLength(1);
    expect(parseArmsFile(JSON.stringify([arm("a"), arm("b")]), "f")).toHaveLength(2);
    expect(() => parseArmsFile('{"nope":1}', "f")).toThrow("f:");
    expect(() => parseArmsFile('[{"arm":1}]', "f")).toThrow("each arm");
  });

  it("combine keeps order and refuses a duplicate arm name instead of overwriting", () => {
    expect(combine([arm("a")], [arm("b")]).arms.map((a) => a.arm)).toEqual(["a", "b"]);
    expect(() => combine([arm("a")], [arm("a")])).toThrow('duplicate arm "a"');
  });

  it("renderMarkdown labels token fields as estimates and names an arm with no tools", () => {
    const md = renderMarkdown(combine([{ ...arm("none"), iterations: [] }]));
    expect(md).toContain("ESTIMATES");
    expect(md).toContain("| none | (none) | stable | stable |");
  });
});
