// Run: bun test apps/cli/tests/eval-args.test.ts --timeout 15000
//
// `rax eval run --provider <name>` used to cast the name unchecked: a typo, or
// a real provider other than anthropic/openai, ran on the test provider while
// the summary printed the name the user typed.
import { describe, expect, it, spyOn } from "bun:test";
import { parseEvalRunArgs, runEval } from "../src/commands/eval.js";
import { VALID_PROVIDERS } from "../src/providers.js";

describe("rax eval run argument validation", () => {
  it("defaults to the keyless test provider", () => {
    expect(parseEvalRunArgs(["run", "--suite", "s.json"])).toEqual({
      suitePath: "s.json",
      provider: "test",
      agentConfig: "default",
    });
  });

  it("accepts every provider the CLI accepts", () => {
    for (const provider of VALID_PROVIDERS) {
      expect(parseEvalRunArgs(["run", "--suite", "s.json", "--provider", provider]).provider).toBe(
        provider,
      );
    }
  });

  it("rejects an unknown provider and lists the valid ones", () => {
    expect(() => parseEvalRunArgs(["run", "--suite", "s.json", "--provider", "antropic"])).toThrow(
      `Invalid provider: antropic. Valid options: ${VALID_PROVIDERS.join(", ")}`,
    );
  });

  it("the usage lists the same providers, from the same source", () => {
    let message = "";
    try {
      parseEvalRunArgs(["run"]);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(`[--provider ${VALID_PROVIDERS.join("|")}]`);
  });

  it("runEval exits 1 on an unknown provider before loading the suite", async () => {
    class ExitCalled extends Error {}
    const errors: string[] = [];
    const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    const exit = spyOn(process, "exit").mockImplementation(() => {
      throw new ExitCalled("process.exit called");
    });
    try {
      await expect(runEval(["run", "--suite", "missing.json", "--provider", "nope"])).rejects.toThrow(
        ExitCalled,
      );
      expect(exit).toHaveBeenCalledWith(1);
      expect(errors.join("\n")).toContain("Invalid provider: nope");
    } finally {
      error.mockRestore();
      exit.mockRestore();
    }
  });
});
