import { describe, expect, it, afterEach, beforeEach } from "bun:test";
import { Effect, Ref } from "effect";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileRoot } from "../src/skills/file-root.js";
import {
  DEFAULT_SCRATCHPAD_SPILL_THRESHOLD_BYTES,
  defaultSpillBaseDir,
  isSafeSpillSegment,
  resolveRunSpillDir,
  resolveRunSpillPath,
  resolveScratchpadValue,
  resolveScratchpadValueFrom,
  runSpillRelativePath,
  setScratchpadBounded,
  writeRunSpillFile,
} from "../src/scratchpad-spill.js";
import { makeRecallHandler } from "../src/skills/recall.js";

// #47 + Wave C-1: the scratchpad's in-memory Map spills past a byte threshold
// onto the single canonical run-scoped store (`<baseDir>/.rax/runs/<runId>/obs/`),
// shared with oversize tool results, and `resolveScratchpadValue` / `recall()`
// read spilled entries back transparently.

const NAMESPACE = "test-scratchpad-spill";
let baseDir: string;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), "rax-spill-test-"));
});

afterEach(() => {
  if (existsSync(baseDir)) rmSync(baseDir, { recursive: true, force: true });
});

describe("canonical run-scoped spillover helpers", () => {
  it("validates safe path segments and rejects traversal or empty inputs", () => {
    expect(isSafeSpillSegment("run-01ABC_xyz.1")).toBe(true);
    expect(isSafeSpillSegment("_tool_result_1")).toBe(true);
    expect(isSafeSpillSegment("")).toBe(false);
    expect(isSafeSpillSegment(".")).toBe(false);
    expect(isSafeSpillSegment("..")).toBe(false);
    expect(isSafeSpillSegment("../escape")).toBe(false);
    expect(isSafeSpillSegment("a/b")).toBe(false);
    expect(isSafeSpillSegment("a\\b")).toBe(false);
  });

  it("builds canonical .rax/runs/<runId>/obs/<keyOrSeq>.txt relative and absolute paths", () => {
    expect(runSpillRelativePath("run-1", 0)).toBe(".rax/runs/run-1/obs/0.txt");
    expect(runSpillRelativePath("run-1", "_tool_result_4")).toBe(".rax/runs/run-1/obs/_tool_result_4.txt");
    expect(runSpillRelativePath("../bad", 0)).toBeUndefined();
    expect(runSpillRelativePath("run-1", -1)).toBeUndefined();
    expect(runSpillRelativePath("run-1", 1.5)).toBeUndefined();
    expect(runSpillRelativePath("run-1", "../bad")).toBeUndefined();

    expect(resolveRunSpillDir("run-1", baseDir)).toBe(join(baseDir, ".rax", "runs", "run-1", "obs"));
    expect(resolveRunSpillDir("..", baseDir)).toBeUndefined();
    expect(resolveRunSpillPath("run-1", "k1", baseDir)).toBe(
      join(baseDir, ".rax", "runs", "run-1", "obs", "k1.txt"),
    );
  });

  it("writeRunSpillFile writes with 0o700 dir / 0o600 file permissions and supports skipIfSameSize", () => {
    const first = writeRunSpillFile("run-42", 0, "hello world", { baseDir });
    expect(first).toBeDefined();
    expect(first!.relPath).toBe(".rax/runs/run-42/obs/0.txt");
    expect(first!.absPath).toBe(join(baseDir, ".rax", "runs", "run-42", "obs", "0.txt"));
    expect(first!.bytes).toBe(11);
    expect(readFileSync(first!.absPath, "utf8")).toBe("hello world");
    expect(statSync(first!.absPath).mode & 0o777).toBe(0o600);
    expect(statSync(resolveRunSpillDir("run-42", baseDir)!).mode & 0o777).toBe(0o700);

    // With skipIfSameSize, a same-length write keeps existing disk bytes.
    const skipped = writeRunSpillFile("run-42", 0, "DIFFERENT!!", { baseDir, skipIfSameSize: true });
    expect(skipped?.bytes).toBe(11);
    expect(readFileSync(first!.absPath, "utf8")).toBe("hello world");

    // Without skipIfSameSize, an overwrite updates the file.
    const overwritten = writeRunSpillFile("run-42", 0, "DIFFERENT!!", { baseDir });
    expect(overwritten?.bytes).toBe(11);
    expect(readFileSync(first!.absPath, "utf8")).toBe("DIFFERENT!!");

    // Invalid segments return undefined without throwing.
    expect(writeRunSpillFile("../evil", "k1", "x", { baseDir })).toBeUndefined();
    expect(writeRunSpillFile("run-42", "../evil", "x", { baseDir })).toBeUndefined();
  });
});

describe("setScratchpadBounded", () => {
  it("stores small values in memory, under threshold", () => {
    const scratchpad = new Map<string, string>();
    setScratchpadBounded(scratchpad, "k1", "small value", NAMESPACE, 1000, baseDir);
    expect(scratchpad.get("k1")).toBe("small value");
    expect(existsSync(resolveRunSpillDir(NAMESPACE, baseDir)!)).toBe(false);
  });

  it("spills to canonical .rax/runs/<namespace>/obs/<key>.txt once the aggregate exceeds the threshold", () => {
    const scratchpad = new Map<string, string>();
    setScratchpadBounded(scratchpad, "k1", "a".repeat(50), NAMESPACE, 100, baseDir);
    setScratchpadBounded(scratchpad, "k2", "b".repeat(80), NAMESPACE, 100, baseDir); // 50+80 > 100
    expect(scratchpad.get("k1")).toBe("a".repeat(50));
    const marker = scratchpad.get("k2")!;
    const expectedPath = resolveRunSpillPath(NAMESPACE, "k2", baseDir)!;
    expect(marker).toBe(`[SPILLED_TO_DISK:${expectedPath}]`);
    expect(existsSync(expectedPath)).toBe(true);
    expect(expectedPath).not.toContain(".reactive-agents/spill");
  });

  it("resolveScratchpadValueFrom reads a spilled entry back to its full content", () => {
    const scratchpad = new Map<string, string>();
    const bigValue = "x".repeat(200);
    setScratchpadBounded(scratchpad, "k1", bigValue, NAMESPACE, 10, baseDir);
    const marker = scratchpad.get("k1")!;
    expect(marker.startsWith("[SPILLED_TO_DISK:")).toBe(true);
    expect(resolveScratchpadValueFrom(marker, baseDir)).toBe(bigValue);
  });

  it("resolveScratchpadValue stays single-arg safe for Array.prototype.map", () => {
    expect(["plain", ""].map(resolveScratchpadValue)).toEqual(["plain", ""]);
  });

  it("resolveScratchpadValueFrom leaves markers outside .rax/runs/<runId>/obs/ inert", () => {
    const stray = join(baseDir, ".rax", "runs", NAMESPACE, "state.json");
    mkdirSync(join(baseDir, ".rax", "runs", NAMESPACE), { recursive: true });
    writeFileSync(stray, "secret-state", "utf8");
    const marker = `[SPILLED_TO_DISK:${stray}]`;
    expect(resolveScratchpadValueFrom(marker, baseDir)).toBe(marker);
  });

  it("resolveScratchpadValue returns a non-marker string unchanged", () => {
    expect(resolveScratchpadValue("plain content")).toBe("plain content");
    expect(resolveScratchpadValue("")).toBe("");
  });

  it("different namespaces don't collide on the same key", () => {
    const a = new Map<string, string>();
    const b = new Map<string, string>();
    setScratchpadBounded(a, "same-key", "value-a".repeat(50), `${NAMESPACE}-a`, 10, baseDir);
    setScratchpadBounded(b, "same-key", "value-b".repeat(50), `${NAMESPACE}-b`, 10, baseDir);
    expect(resolveScratchpadValueFrom(a.get("same-key")!, baseDir)).toBe("value-a".repeat(50));
    expect(resolveScratchpadValueFrom(b.get("same-key")!, baseDir)).toBe("value-b".repeat(50));
  });

  it("falls back to in-memory storage for unsafe namespace or key segments", () => {
    const scratchpad = new Map<string, string>();
    const bigValue = "y".repeat(200);
    const res1 = setScratchpadBounded(scratchpad, "k1", bigValue, "../escape", 10, baseDir);
    expect(res1.spilled).toEqual([]);
    expect(scratchpad.get("k1")).toBe(bigValue);

    const res2 = setScratchpadBounded(scratchpad, "../bad-key", bigValue, NAMESPACE, 10, baseDir);
    expect(res2.spilled).toEqual([]);
    expect(scratchpad.get("../bad-key")).toBe(bigValue);
  });

  it("degrades to in-memory storage instead of throwing when the spill write fails (health sweep 2026-08-16)", () => {
    // Make the spill directory's own path unusable: create a FILE where the
    // run dir needs to be a directory, so mkdirSync(..., {recursive}) fails.
    const unwritableNamespace = `${NAMESPACE}-unwritable`;
    const runsDir = join(baseDir, ".rax", "runs");
    mkdirSync(runsDir, { recursive: true });
    const blockedPath = join(runsDir, unwritableNamespace);
    writeFileSync(blockedPath, "blocking file");

    const scratchpad = new Map<string, string>();
    const bigValue = "y".repeat(200);
    expect(() => setScratchpadBounded(scratchpad, "k1", bigValue, unwritableNamespace, 10, baseDir)).not.toThrow();
    // No disk spill possible -- falls back to storing the value directly.
    expect(scratchpad.get("k1")).toBe(bigValue);
  });
});

// Per-call context attribution records a `spilled` ContextItemChange; the
// write must report what it spilled so the kernel need not re-scan the map.
describe("setScratchpadBounded result", () => {
  it("returns the spilled key and its size when the write spills", () => {
    const scratchpad = new Map<string, string>();
    const bigValue = "z".repeat(200);
    const result = setScratchpadBounded(scratchpad, "_tool_result_7", bigValue, NAMESPACE, 10, baseDir);
    expect(result.spilled).toEqual([{ key: "_tool_result_7", chars: 200 }]);
    expect(scratchpad.get("_tool_result_7")!.startsWith("[SPILLED_TO_DISK:")).toBe(true);
  });

  it("returns nothing spilled when the value stays in memory", () => {
    const scratchpad = new Map<string, string>();
    const result = setScratchpadBounded(scratchpad, "k1", "small", NAMESPACE, 1000, baseDir);
    expect(result.spilled).toEqual([]);
  });

  it("returns nothing spilled when the disk write fails and falls back to memory", () => {
    const unwritableNamespace = `${NAMESPACE}-unwritable-result`;
    const runsDir = join(baseDir, ".rax", "runs");
    mkdirSync(runsDir, { recursive: true });
    const blockedPath = join(runsDir, unwritableNamespace);
    writeFileSync(blockedPath, "blocking file");

    const scratchpad = new Map<string, string>();
    const result = setScratchpadBounded(scratchpad, "k1", "y".repeat(200), unwritableNamespace, 10, baseDir);
    expect(result.spilled).toEqual([]);
    expect(scratchpad.get("k1")).toBe("y".repeat(200));
  });
});

describe("recall() resolution of canonical spilled entries", () => {
  it("reads, searches, and lists spilled [SPILLED_TO_DISK:...] entries transparently without found:false", async () => {
    const scratchpad = new Map<string, string>();
    const payload = [
      "Header: Canonical Spillover Report",
      "Metric: p99 latency = 18ms",
      "Detail: " + "alpha ".repeat(80),
    ].join("\n");
    const spillRes = setScratchpadBounded(scratchpad, "_tool_result_1", payload, NAMESPACE, 10, baseDir);
    expect(spillRes.spilled).toHaveLength(1);
    expect(scratchpad.get("_tool_result_1")!.startsWith("[SPILLED_TO_DISK:")).toBe(true);

    const storeRef = Effect.runSync(Ref.make(scratchpad));
    const handler = makeRecallHandler(storeRef, { spillBaseDir: baseDir });

    const fullRead = (await Effect.runPromise(handler({ key: "_tool_result_1", full: true }))) as {
      found?: boolean;
      key: string;
      content: string;
      truncated: boolean;
    };
    expect(fullRead.found).not.toBe(false);
    expect(fullRead.content).toBe(payload);
    expect(fullRead.truncated).toBe(false);

    const searchRead = (await Effect.runPromise(handler({ key: "_tool_result_1", query: "p99 18ms" }))) as {
      found: boolean;
      totalMatches: number;
      matches: Array<{ line: string }>;
    };
    expect(searchRead.found).toBe(true);
    expect(searchRead.totalMatches).toBe(1);
    expect(searchRead.matches[0]!.line).toContain("18ms");

    const crossSearch = (await Effect.runPromise(handler({ query: "Canonical Spillover" }))) as {
      totalMatches: number;
      matches: Array<{ key: string }>;
    };
    expect(crossSearch.totalMatches).toBe(1);
    expect(crossSearch.matches[0]!.key).toBe("_tool_result_1");

    const listed = (await Effect.runPromise(handler({}))) as {
      entries: Array<{ key: string; bytes: number; preview: string }>;
    };
    expect(listed.entries[0]!.key).toBe("_tool_result_1");
    expect(listed.entries[0]!.bytes).toBe(payload.length);
    expect(listed.entries[0]!.preview).toContain("Header: Canonical Spillover Report");
    expect(listed.entries[0]!.preview).not.toContain("[SPILLED_TO_DISK:");
  });
});

describe("default spill base = active fileRoot; single entries over 16 KB spill", () => {
  it("defaultSpillBaseDir() returns the active fileRoot instead of process.cwd()", () => {
    const dir = withFileRoot(baseDir, () => defaultSpillBaseDir());
    expect(dir).toBe(baseDir);
    expect(dir).not.toBe(process.cwd());
  });

  it("spills one entry > 16 KB under fileRoot and resolves it back", () => {
    const payload = "x".repeat(16_385);
    const scratchpad = new Map<string, string>();
    const res = withFileRoot(baseDir, () => setScratchpadBounded(scratchpad, "_tool_result_1", payload, NAMESPACE));
    expect(res.spilled).toEqual([{ key: "_tool_result_1", chars: payload.length }]);

    const expectedPath = resolveRunSpillPath(NAMESPACE, "_tool_result_1", baseDir)!;
    expect(scratchpad.get("_tool_result_1")).toBe(`[SPILLED_TO_DISK:${expectedPath}]`);
    expect(existsSync(expectedPath)).toBe(true);
    expect(expectedPath.startsWith(baseDir)).toBe(true);
    expect(withFileRoot(baseDir, () => resolveScratchpadValue(scratchpad.get("_tool_result_1")!))).toBe(payload);
  });

  it("keeps entries <= 16 KB in memory under the default threshold", () => {
    const payload = "y".repeat(16_384);
    const scratchpad = new Map<string, string>();
    const res = withFileRoot(baseDir, () => setScratchpadBounded(scratchpad, "_tool_result_2", payload, NAMESPACE));
    expect(res.spilled).toEqual([]);
    expect(scratchpad.get("_tool_result_2")).toBe(payload);
  });

  it("an explicit thresholdBytes disables the 16 KB single-entry rule", () => {
    const payload = "z".repeat(20_000);
    const scratchpad = new Map<string, string>();
    const res = withFileRoot(baseDir, () =>
      setScratchpadBounded(scratchpad, "_tool_result_3", payload, NAMESPACE, DEFAULT_SCRATCHPAD_SPILL_THRESHOLD_BYTES - 1, baseDir),
    );
    expect(res.spilled).toEqual([]);
    expect(scratchpad.get("_tool_result_3")).toBe(payload);
  });

  it("writes exactly the bytes it was given, JSON included", () => {
    // Raw text on purpose: a JSON.parse round trip turns 9007199254740993 into
    // ...992, so comparing parsed values would not notice a changed id.
    const samples: Readonly<Record<string, string>> = {
      minified: `{"rows":[{"id":9007199254740993,"price":1.0,"name":"caf\u00e9"},{"id":-9007199254740995,"price":1e3}]}`,
      duplicateKeys: `{"a":1,"a":2}`,
      outerWhitespace: ` \n[1, 2,3]\r\n\n`,
      indented: `{\n\t"id": 9007199254740993\n}\n`,
      plainText: "line 1\r\nline 2\n",
      over2MB: `{"id":9007199254740993,"blob":"${"a".repeat(2 * 1024 * 1024)}"}`,
    };
    for (const [name, text] of Object.entries(samples)) {
      const expected = Buffer.from(text, "utf8");
      const written = writeRunSpillFile("run-exact", name, text, { baseDir });
      expect(written?.bytes).toBe(expected.byteLength);
      expect({ name, same: readFileSync(written!.absPath).equals(expected) }).toEqual({ name, same: true });
    }
  });

  it("a minified JSON result spilled from the scratchpad comes back as the same string", () => {
    const rows = Array.from({ length: 800 }, (_, i) => `{"id":${9007199254740993n + BigInt(2 * i)},"n":"row-${i}"}`);
    const payload = `{"rows":[${rows.join(",")}]}`;
    const scratchpad = new Map<string, string>();
    const res = setScratchpadBounded(scratchpad, "_tool_result_1", payload, NAMESPACE, undefined, baseDir);
    expect(res.spilled).toEqual([{ key: "_tool_result_1", chars: payload.length }]);

    const onDisk = readFileSync(resolveRunSpillPath(NAMESPACE, "_tool_result_1", baseDir)!);
    expect(onDisk.equals(Buffer.from(payload, "utf8"))).toBe(true);
    expect(resolveScratchpadValueFrom(scratchpad.get("_tool_result_1")!, baseDir) === payload).toBe(true);
  });
});
