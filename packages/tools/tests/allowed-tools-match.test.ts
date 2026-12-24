import { describe, expect, test } from "bun:test";
import { matchesAllowedTool } from "@reactive-agents/tools";

describe("matchesAllowedTool", () => {
  test("an exact entry matches only that tool", () => {
    expect(matchesAllowedTool("file-read", ["web-search", "file-read"])).toBe(true);
    expect(matchesAllowedTool("matrix/echo", ["matrix/echo"])).toBe(true);
    expect(matchesAllowedTool("file-read-all", ["file-read"])).toBe(false);
    expect(matchesAllowedTool("file", ["file-read"])).toBe(false);
  });

  test("'<server>/*' matches every tool of that server", () => {
    expect(matchesAllowedTool("matrix/echo", ["file-read", "matrix/*"])).toBe(true);
    expect(matchesAllowedTool("matrix/rooms/list", ["matrix/*"])).toBe(true);
  });

  test("'<server>/*' never matches another server or a tool without a server", () => {
    expect(matchesAllowedTool("github/echo", ["matrix/*"])).toBe(false);
    expect(matchesAllowedTool("other/matrix/echo", ["matrix/*"])).toBe(false);
    expect(matchesAllowedTool("matrix", ["matrix/*"])).toBe(false);
  });

  test("a server whose name is a prefix of another does not match it", () => {
    expect(matchesAllowedTool("matrix/echo", ["mat/*"])).toBe(false);
    expect(matchesAllowedTool("mat/echo", ["matrix/*"])).toBe(false);
  });

  test("'<server>/*' does not match the bare '<server>/'", () => {
    expect(matchesAllowedTool("matrix/", ["matrix/*"])).toBe(false);
  });

  test("'*' is a wildcard only as '<server>/*'", () => {
    for (const entry of ["*", "matrix*", "matrix/e*", "*/echo"]) {
      expect(matchesAllowedTool("matrix/echo", [entry])).toBe(false);
    }
    expect(matchesAllowedTool("file-read", ["*"])).toBe(false);
  });

  test("entries are compared as given, without trimming", () => {
    expect(matchesAllowedTool("file-read", [" file-read "])).toBe(false);
    expect(matchesAllowedTool("matrix/echo", ["matrix/* "])).toBe(false);
  });

  test("an empty list matches nothing", () => {
    expect(matchesAllowedTool("file-read", [])).toBe(false);
    expect(matchesAllowedTool("matrix/echo", [])).toBe(false);
  });
});
