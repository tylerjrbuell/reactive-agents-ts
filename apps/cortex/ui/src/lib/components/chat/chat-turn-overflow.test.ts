/**
 * Style pin: at 390px an assistant turn's usage line ("40k in · 8k out · 4 calls", "2000000 tok/s · TTFT 4ms")
 * is two nowrap pieces. The turn's single grid track must be `minmax(0, 1fr)` and the usage wrapper must wrap,
 * or the track grows to the line's width (355px in a 342px thread) and clips the turn's right edge.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (name: string): string => readFileSync(join(import.meta.dir, name), "utf8");

describe("assistant turn overflow at phone width", () => {
  test("the turn grid caps its track so wide content cannot widen the thread", () => {
    expect(read("ChatAssistantTurn.svelte")).toMatch(/\.turn\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });
  test("the usage wrapper wraps its pieces and stays inside the header", () => {
    expect(read("ChatAssistantTurn.svelte")).toMatch(/\.usage\s*\{[^}]*flex-wrap:\s*wrap[^}]*max-width:\s*100%/);
  });
});
