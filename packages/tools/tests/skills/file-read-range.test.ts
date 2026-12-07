// Seam pin: skills/file-read-range.ts + fileReadHandler wiring (GitHub #308).
// Models miscounted lines in a raw read; reads are now numbered and rangeable.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileReadHandler, withFileRoot } from "../../src/skills/file-operations.js";
import { parseReadRange, serveRange, splitLines } from "../../src/skills/file-read-range.js";

let root = "";
const FIVE = "alpha\nbeta\ngamma\ndelta\nepsilon\n";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ra-file-read-range-"));
  writeFileSync(join(root, "five.txt"), FIVE);
  writeFileSync(join(root, "empty.txt"), "");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const read = (args: Record<string, unknown>): Promise<unknown> =>
  withFileRoot(root, () => Effect.runPromise(fileReadHandler(args)));
const readFail = (args: Record<string, unknown>): Promise<string> =>
  withFileRoot(root, () => Effect.runPromise(Effect.flip(fileReadHandler(args)))).then((e) => e.message);

describe("file-read numbers lines by default", () => {
  test("cat -n style: right-aligned number, tab, text; one trailing newline adds no line", async () => {
    expect(await read({ path: "five.txt" })).toBe(
      "     1\talpha\n     2\tbeta\n     3\tgamma\n     4\tdelta\n     5\tepsilon",
    );
  });

  test("lineNumbers: false returns the raw bytes exactly", async () => {
    expect(await read({ path: "five.txt", lineNumbers: false })).toBe(FIVE);
    expect(await read({ path: "five.txt", lineNumbers: "false" })).toBe(FIVE);
  });

  test("an empty file reads as an empty string", async () => {
    expect(await read({ path: "empty.txt" })).toBe("");
  });
});

describe("file-read offset/limit", () => {
  test("serves the range with its original line numbers and reports the rest", async () => {
    expect(await read({ path: "five.txt", offset: 2, limit: 2 })).toEqual({
      content: "     2\tbeta\n     3\tgamma",
      startLine: 2,
      endLine: 3,
      totalLines: 5,
      continues: true,
      nextOffset: 4,
      path: join(root, "five.txt"),
    });
  });

  test("a range reaching the end does not continue", async () => {
    const r = (await read({ path: "five.txt", offset: 4 })) as Record<string, unknown>;
    expect(r.endLine).toBe(5);
    expect(r.continues).toBe(false);
    expect(r.nextOffset).toBeUndefined();
  });

  test("raw range with lineNumbers: false", async () => {
    const r = (await read({ path: "five.txt", offset: 1, limit: 2, lineNumbers: false })) as { content: string };
    expect(r.content).toBe("alpha\nbeta");
  });

  test("offset past the end serves nothing and says so", async () => {
    const r = (await read({ path: "five.txt", offset: 9 })) as { content: string; note: string; totalLines: number };
    expect(r.content).toBe("");
    expect(r.totalLines).toBe(5);
    expect(r.note).toContain("past the end");
  });

  test("a non-positive offset is refused with a corrective message", async () => {
    expect(await readFail({ path: "five.txt", offset: 0 })).toContain("offset must be a positive whole number");
  });
});

describe("file-read heals start_line/end_line", () => {
  test("start_line/end_line (inclusive) become offset/limit, and the heal is noted", async () => {
    const r = (await read({ path: "five.txt", start_line: 2, end_line: 4 })) as Record<string, unknown>;
    expect(r.startLine).toBe(2);
    expect(r.endLine).toBe(4);
    expect(r.content).toBe("     2\tbeta\n     3\tgamma\n     4\tdelta");
    expect(String(r.note)).toContain("start_line");
    expect(String(r.note)).toContain("end_line");
  });

  test("explicit offset/limit win over aliases", () => {
    const r = parseReadRange({ offset: 3, start_line: 1 });
    expect(r.offset).toBe(3);
    expect(r.notes).toEqual([]);
  });

  test("an end before the start is refused", () => {
    expect(() => parseReadRange({ start_line: 4, end_line: 2 })).toThrow("before the first line");
  });
});

describe("file-edit still matches on text", () => {
  test("numbered display does not alter the file; raw read round-trips", async () => {
    // The numbers live only in the read result: the file's bytes are untouched.
    await read({ path: "five.txt" });
    expect(await read({ path: "five.txt", lineNumbers: false })).toBe(FIVE);
  });
});

describe("pure helpers", () => {
  test("splitLines keeps an interior blank line and CR", () => {
    expect(splitLines("a\n\nb\r\n")).toEqual(["a", "", "b\r"]);
  });
  test("serveRange limit larger than the file clamps", () => {
    expect(serveRange("a\nb", { offset: 1, limit: 99, notes: [] }, false).content).toBe("a\nb");
  });
});
