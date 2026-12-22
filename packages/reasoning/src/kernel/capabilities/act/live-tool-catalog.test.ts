import { describe, it, expect } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { liveToolCatalog } from "./live-tool-catalog.js";

const SRC_ROOT = resolve(import.meta.dir, "../../..");
const ACCESSOR = "live-tool-catalog.ts";
const LISTING_CALL = 'listTools({ source: "mcp" })';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

describe("liveToolCatalog", () => {
  it("is the only source file under reasoning/src that lists live MCP tools", () => {
    const offenders = sourceFiles(SRC_ROOT).filter(
      (file) => !file.endsWith(ACCESSOR) && readFileSync(file, "utf8").includes(LISTING_CALL),
    );
    expect(offenders).toEqual([]);
  });

  const base = [{ name: "a", description: "base a", parameters: [] }];

  it("merges live tools into the base, live entry winning by name", async () => {
    const service = {
      listTools: () =>
        Effect.succeed([
          { name: "a", description: "live a", parameters: [] },
          { name: "b", description: "live b", parameters: [] },
        ]),
    };
    const merged = await Effect.runPromise(liveToolCatalog(base, service));
    expect(merged.map((s) => [s.name, s.description])).toEqual([["a", "live a"], ["b", "live b"]]);
  });

  it("returns the base without a ToolService or when listing defects", async () => {
    expect(await Effect.runPromise(liveToolCatalog(base, undefined))).toBe(base);
    const throwing = { listTools: () => Effect.die("boom") };
    expect(await Effect.runPromise(liveToolCatalog(base, throwing))).toBe(base);
  });
});
