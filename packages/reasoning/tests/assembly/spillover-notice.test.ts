// An oversize tool result is saved exact and replaced by a three-line notice
// that names only readers the model has. Result-store previews (a result whose
// text was never sized) warn against guessing and point to recall.
import { describe, expect, it, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { withFileRoot } from "@reactive-agents/tools";
import {
  renderRecallHint,
  SURFACED_RECALL_REF,
  surfacedRecallRefs,
} from "../../src/assembly/ref-grammar.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { executeNativeToolCall } from "../../src/kernel/capabilities/act/tool-execution.js";
import type { ToolServiceInstance } from "../../src/kernel/state/kernel-state.js";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "p2-spill-notice-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const KEY = "_tool_result_1";
const PATH = `.rax/runs/run-p2/obs/${KEY}.txt`;

/** One native call of `name` returning `result`, with a file root of its own. */
async function call(args: {
  readonly result: unknown;
  readonly tools: readonly string[];
  readonly budget?: number;
  readonly name?: string;
  readonly input?: Record<string, unknown>;
  readonly scratchpad?: Map<string, string>;
}) {
  const base = tmp();
  const scratchpad = args.scratchpad ?? new Map<string, string>();
  const toolService: ToolServiceInstance = {
    execute: () => Effect.succeed({ success: true, result: args.result }),
    getTool: () => Effect.fail({ _tag: "ToolNotFoundError" }),
    listTools: () => Effect.succeed([]),
  };
  const out = await withFileRoot(base, () =>
    Effect.runPromise(
      executeNativeToolCall(toolService, { id: "c1", name: args.name ?? "search", arguments: args.input ?? {} }, "agent-1", "run-p2", {
        compression: { budget: args.budget ?? 800, previewItems: 3, autoStore: true },
        scratchpad,
        exposedToolNames: new Set(args.tools),
      }),
    ),
  );
  return { out, base, scratchpad };
}

/** A search page: 18 listings with long opaque ids and base64 cursors, pretty-printed. */
const LISTINGS = JSON.stringify(
  {
    pageCursor: Buffer.from("cursor ".repeat(60)).toString("base64"),
    results: Array.from({ length: 18 }, (_, i) => ({
      id: Buffer.from(`listing-${i} `.repeat(12)).toString("base64"),
      title: `Oak desk number ${i}`,
      description: `A sturdy desk, lightly used. ${"Ships in two days. ".repeat(55)}`,
      cursor: Buffer.from(`after-${i} `.repeat(10)).toString("base64"),
    })),
  },
  null,
  2,
);

describe("the oversize notice", () => {
  it("is three lines: size and path, the readers, a clean head; the file holds the exact text", async () => {
    expect(LISTINGS.length).toBeGreaterThan(20_000);
    const { out, base, scratchpad } = await call({ result: LISTINGS, tools: ["search", "file-read", "recall"] });
    const lines = out.content.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      `[search result: ${Buffer.byteLength(LISTINGS)} bytes, too large to show here (preview only). Saved in full as ${PATH}.]`,
    );
    expect(lines[1]).toBe(`Read it with file-read({"path":"${PATH}"}) or ${renderRecallHint(KEY)}.`);
    expect(lines[2]).toContain("Oak desk number 0");
    expect(lines[2]!.length).toBeLessThan(600);
    // No cursor or id fills the head.
    expect(lines[2]).not.toMatch(/[A-Za-z0-9+/=]{33,}/);
    expect(readFileSync(join(base, PATH), "utf8")).toBe(LISTINGS);
    expect(scratchpad.has(KEY)).toBe(true);
    expect(surfacedRecallRefs(out.content)).toContain(KEY);
  });

  it("bounds the head by characters: minified JSON is one line", async () => {
    const { out } = await call({ result: JSON.stringify(JSON.parse(LISTINGS)), tools: ["recall"] });
    expect(out.content.split("\n")).toHaveLength(3);
    expect(out.content.length).toBeLessThan(1000);
  });

  it("names only a reader the model has", async () => {
    const noFileReader = await call({ result: LISTINGS, tools: ["search", "recall"] });
    expect(noFileReader.out.content).toContain(`Read it with ${renderRecallHint(KEY)}.`);
    expect(noFileReader.out.content).not.toContain("file-read");
    const noRecall = await call({ result: LISTINGS, tools: ["search", "file-read"] });
    expect(noRecall.out.content).toContain(`Read it with file-read({"path":"${PATH}"}).`);
    expect(noRecall.out.content).not.toContain("recall(");
    const neither = await call({ result: LISTINGS, tools: ["search"] });
    expect(neither.out.content).not.toContain("Read it with");
    expect(neither.out.content.length).toBeLessThanOrEqual(900);
  });

  it("a result of exactly the budget arrives unchanged and nothing is saved", async () => {
    const text = JSON.stringify({ content: [{ type: "text", text: "y".repeat(700) }] });
    const { out, base, scratchpad } = await call({ result: text, tools: ["recall"], budget: text.length });
    expect(out.content).toBe(text);
    expect(out.storedKey).toBeUndefined();
    expect(scratchpad.size).toBe(0);
    expect(existsSync(join(base, ".rax"))).toBe(false);
  });

  it("reading the saved file back shows text and the next line, never another notice", async () => {
    const body = Array.from({ length: 200 }, (_, i) => `row ${i + 1}`).join("\n");
    const { out, base, scratchpad } = await call({
      name: "file-read",
      input: { path: PATH },
      result: body,
      tools: ["file-read", "recall"],
      scratchpad: new Map([[KEY, body]]),
    });
    expect(out.content.startsWith("row 1\nrow 2\n")).toBe(true);
    const next = /Continue at line (\d+) \(offset \1\)/.exec(out.content);
    expect(out.content).toContain(`row ${Number(next?.[1]) - 1}\n`);
    expect(out.content).not.toContain(`row ${next?.[1]}\n`);
    expect([...scratchpad.keys()]).toEqual([KEY]);
    expect(existsSync(join(base, ".rax"))).toBe(false);
  });

  it("a shell command over the saved file keeps its stderr and exit code, and is not told a line offset", async () => {
    const { out, scratchpad } = await call({
      name: "shell-execute",
      input: { command: `cat ${PATH}` },
      result: { success: true, output: "row\n".repeat(600), stderr: "warning: slow disk", exitCode: 1 },
      tools: ["shell-execute", "recall"],
    });
    expect(out.content).toContain("warning: slow disk");
    expect(out.content).toMatch(/exit code:? 1/i);
    expect(out.content).not.toContain("Continue at line");
    expect(out.content).not.toContain("too large to show here");
    expect(scratchpad.size).toBe(0);
  });
});

describe("recall pointers", () => {
  it("ref-grammar supports query mode and satisfies SURFACED_RECALL_REF round-trip", () => {
    const hint = renderRecallHint("_tool_result_1", "query");
    expect(hint).toContain('"key": "_tool_result_1"');
    expect(hint).toContain('"query":');
    expect(SURFACED_RECALL_REF.test(hint)).toBe(true);
    expect(surfacedRecallRefs(hint)).toContain("_tool_result_1");
  });

  it("ResultStore.preview warns against guessing/fabricating and points to recall(key, query)", () => {
    const store = new ResultStore();
    const big = Array.from({ length: 500 }, (_, i) => `{"sku":"SKU-${i}","qty":${i}}`).join("\n");
    store.putWithRef("_tool_result_1", "file-read", big, true);

    const preview = store.preview("_tool_result_1", 600, { recallCallable: true });
    expect(preview).toMatch(/do not guess|fabricate/i);
    expect(preview).not.toContain("Summarize from the sections shown above");
    expect(preview).toContain('recall({"key": "_tool_result_1", "query":');
  });
});
