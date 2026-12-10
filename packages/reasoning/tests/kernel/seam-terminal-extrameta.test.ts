// Pin: no non-test caller passes `terminatedBy` inside an `extraMeta` object
// literal. `TerminalExtraMeta` (state/terminal-authority.ts) already makes tsc
// reject it; this source scan covers what tsc cannot (tests are outside the
// tsconfig, and a loosened type would otherwise go unnoticed).
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../../src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : [];
  });
}

/** Body of every `extraMeta: { ... }` literal in `text` (brace-matched). */
export function extraMetaLiterals(text: string): string[] {
  const out: string[] = [];
  const re = /extraMeta\??:\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < text.length && depth > 0) {
      const c = text[i++];
      if (c === "{") depth++;
      else if (c === "}") depth--;
    }
    out.push(text.slice(re.lastIndex, i - 1));
  }
  return out;
}

const passesTerminatedBy = (body: string): boolean => /(^|[\s,{])terminatedBy\s*[:,}]/.test(body);

describe("TerminalExtraMeta pin", () => {
  it("scanner flags a terminatedBy extraMeta literal", () => {
    expect(extraMetaLiterals(`f({ extraMeta: { a: 1, terminatedBy: "x" } })`).some(passesTerminatedBy)).toBe(true);
    expect(extraMetaLiterals(`f({ extraMeta: { terminalSite: "x" } })`).some(passesTerminatedBy)).toBe(false);
  });

  it("no non-test caller passes terminatedBy in an extraMeta literal", () => {
    const offenders = sourceFiles(SRC).filter((f) =>
      extraMetaLiterals(readFileSync(f, "utf8")).some(passesTerminatedBy),
    );
    expect(offenders).toEqual([]);
  });
});
