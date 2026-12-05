import { describe, test, expect } from "bun:test";
import { PassThrough } from "node:stream";
import { promptSelect } from "../src/lib/prompts.js";

/**
 * Audit P1-8: typing `banana` at "Which template?" silently scaffolded the
 * default. An unknown answer now says which choice it fell back to.
 */

const OPTIONS = [
  { value: "minimal", label: "minimal" },
  { value: "streaming", label: "streaming" },
] as const;

async function answer(text: string): Promise<{ picked: string; shown: string }> {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.on("data", (chunk: Buffer) => {
    shown += chunk.toString("utf8");
  });
  const pending = promptSelect("Which template?", OPTIONS, "minimal", { input, output });
  input.write(`${text}\n`);
  const picked = await pending;
  return { picked, shown };
}

describe("promptSelect", () => {
  test("an unknown answer prints the fallback it uses", async () => {
    const { picked, shown } = await answer("banana");
    expect(picked).toBe("minimal");
    expect(shown).toContain('Unknown choice "banana", using minimal.');
  });

  test("a number or a value picks that option without a notice", async () => {
    const byNumber = await answer("2");
    expect(byNumber.picked).toBe("streaming");
    expect(byNumber.shown).not.toContain("Unknown choice");
    const byValue = await answer("streaming");
    expect(byValue.picked).toBe("streaming");
  });

  test("an empty answer takes the default without a notice", async () => {
    const { picked, shown } = await answer("");
    expect(picked).toBe("minimal");
    expect(shown).not.toContain("Unknown choice");
  });
});
