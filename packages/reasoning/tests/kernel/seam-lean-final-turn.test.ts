// Run: bun test packages/reasoning/tests/kernel/seam-lean-final-turn.test.ts --timeout 20000
//
// Seam pin for kernel/capabilities/reason/answer-only-facts.ts — the live
// deterministic helpers shared by `final-turn-thinking.ts` and `input-prefetch.ts`.
import { describe, expect, it } from "bun:test";
import {
  isAnswerOnly,
  namedInputsExtractable,
  unreadNamedInputs,
  unreadProseInputs,
  type AnswerOnlyFacts,
} from "../../src/kernel/capabilities/reason/answer-only-facts.js";

const BASE: AnswerOnlyFacts = {
  declaresToolWork: true,
  toolWorkSettled: true,
  inputsRead: true,
  actions: 1,
};

describe("answer-only-facts (pure)", () => {
  it("isAnswerOnly holds only when tool work is declared, settled, and all inputs read", () => {
    expect(isAnswerOnly(BASE)).toBe(true);
    expect(isAnswerOnly({ ...BASE, declaresToolWork: false })).toBe(false);
    expect(isAnswerOnly({ ...BASE, toolWorkSettled: false })).toBe(false);
    expect(isAnswerOnly({ ...BASE, inputsRead: false })).toBe(false);
  });

  it("unreadNamedInputs: names files no tool touched; write targets are not inputs", () => {
    const task = "Read a.json and b.json and add the counts.";
    const step = (type: string, content: string) => ({ type, content });
    expect(unreadNamedInputs(task, [])).toEqual(["a.json", "b.json"]);
    expect(unreadNamedInputs(task, [step("action", '{"path":"./a.json"}')])).toEqual(["b.json"]);
    expect(unreadNamedInputs(task, [step("action", "a.json"), step("observation", "b.json: 3")])).toEqual([]);
    expect(unreadNamedInputs("Write the summary to ./out.md.", [])).toEqual([]);
  });

  it("unreadProseInputs: counts coordinated read objects minus actions taken", () => {
    const act = (n: number) => Array.from({ length: n }, () => ({ type: "action" }));
    const prose = "Use the gather tool to read the first report and the second report, then add the two counts.";
    expect(unreadProseInputs(prose, act(0))).toBe(2);
    expect(unreadProseInputs(prose, act(1))).toBe(1);
    expect(unreadProseInputs(prose, act(2))).toBe(0);
    expect(unreadProseInputs("Read the report and summarize it.", act(0))).toBe(0);
  });

  it("unreadNamedInputs: absolute paths through dot-directories are extracted", () => {
    const dir = "/home/u/proj/.bench-run-123-abc";
    const task = `Read ${dir}/a.json and ${dir}/b.json and add the counts.`;
    expect(unreadNamedInputs(task, [])).toEqual([`${dir}/a.json`, `${dir}/b.json`]);
    expect(unreadNamedInputs(task, [{ type: "action", content: `{"path":"${dir}/a.json"}` }])).toEqual([`${dir}/b.json`]);
    expect(unreadNamedInputs("Read ~/.cfg/a.json and ./.env.local now.", [])).toEqual(["~/.cfg/a.json", ".env.local"]);
  });

  it("namedInputsExtractable: fails closed when a named file cannot be extracted", () => {
    expect(namedInputsExtractable("Read /home/u/.bench-run-1-ab/a.json and add it.")).toBe(true);
    expect(namedInputsExtractable("Summarize the report and tell me which region grew fastest.")).toBe(true);
    expect(namedInputsExtractable("Read /tmp/dir with spaces/x.json")).toBe(true);
    expect(namedInputsExtractable("Read /home/u/run@1/a.json and add it.")).toBe(false);
  });
});
