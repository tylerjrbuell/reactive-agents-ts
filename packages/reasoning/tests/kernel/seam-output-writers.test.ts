// Run: bun run repo test packages/reasoning/tests/kernel/seam-output-writers.test.ts
//
// Ownership pin: `KernelState.output` is written non-null by exactly one file,
// `kernel/loop/runner-helpers/deliverable.ts` (`commitDeliverable`,
// `commitAbstention`, `commitNoAnswer`). Every other `transitionState` patch may
// only CLEAR it (`output: null`). A new raw writer anywhere in `src` goes red.
//
// Scope: a `transitionState(` call whose patch object carries a top-level
// `output` key (`output: <expr>` or shorthand `output`) other than `null`.
// Known blind spot: a patch built elsewhere and passed by reference.
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "../../src");
const SOLE_WRITER = "kernel/loop/runner-helpers/deliverable.ts";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/** Index just past the string/comment starting at `i`, or `i` when none starts there. */
function skipOpaque(s: string, i: number): number {
  const c = s[i];
  if (c === "/" && s[i + 1] === "/") {
    const nl = s.indexOf("\n", i);
    return nl === -1 ? s.length : nl;
  }
  if (c === "/" && s[i + 1] === "*") {
    const end = s.indexOf("*/", i + 2);
    return end === -1 ? s.length : end + 2;
  }
  if (c === "'" || c === '"' || c === "`") {
    let j = i + 1;
    while (j < s.length && s[j] !== c) j += s[j] === "\\" ? 2 : 1;
    return j + 1;
  }
  return i;
}

/** `text` with comment characters blanked, so prose naming `transitionState(` cannot match. */
function withoutComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    const end = skipOpaque(text, i);
    if (end === i) { out += c; i++; continue; }
    const chunk = text.slice(i, end);
    out += c === "/" ? chunk.replace(/[^\n]/g, " ") : chunk;
    i = end;
  }
  return out;
}

/** Non-null top-level `output` keys in `transitionState(...)` patch objects. */
function nonNullOutputWrites(source: string): number {
  const text = withoutComments(source);
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf("transitionState(", from);
    if (at === -1) return count;
    from = at + "transitionState(".length;
    let depth = 0;
    let i = from;
    let patchDepth = -1;
    for (; i < text.length; i++) {
      const skipped = skipOpaque(text, i);
      if (skipped !== i) { i = skipped - 1; continue; }
      const c = text[i]!;
      if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") {
        if (depth === 0) break;
        depth--;
      } else if (c === "{") {
        depth++;
        if (patchDepth === -1) patchDepth = depth;
      } else if (c === "}") {
        depth--;
      } else if (depth === patchDepth && /[A-Za-z_]/.test(c) && !/[\w$.]/.test(text[i - 1] ?? " ")) {
        const m = /^output\b\s*(:(?!\s*null\b)|[,}])/.exec(text.slice(i, i + 40));
        const prev = text.slice(0, i).trimEnd().slice(-1);
        if (m && (prev === "{" || prev === ",")) count++;
      }
    }
    from = Math.max(from, i);
  }
}

describe("KernelState.output writers", () => {
  it("only runner-helpers/deliverable.ts writes a non-null output", () => {
    const writers = sourceFiles(SRC)
      .filter((f) => nonNullOutputWrites(readFileSync(f, "utf8")) > 0)
      .map((f) => relative(SRC, f))
      .sort();
    expect(writers).toEqual([SOLE_WRITER]);
  });

  it("the sole writer holds exactly commitDeliverable, commitAbstention, commitNoAnswer", () => {
    const text = readFileSync(join(SRC, SOLE_WRITER), "utf8");
    expect(nonNullOutputWrites(text)).toBe(3);
  });

  it("detector flags a raw writer and ignores clears", () => {
    expect(nonNullOutputWrites('transitionState(s, { status: "done", output: x })')).toBe(1);
    expect(nonNullOutputWrites("transitionState(s, { output })")).toBe(1);
    expect(nonNullOutputWrites("transitionState(s, { output: null, meta: { output: 1 } })")).toBe(0);
    expect(nonNullOutputWrites("transitionState(s, { priorThought: output, iteration: 1 })")).toBe(0);
    expect(nonNullOutputWrites("// transitionState(s, { output: x })")).toBe(0);
  });
});
