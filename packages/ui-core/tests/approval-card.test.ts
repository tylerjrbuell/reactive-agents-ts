import { describe, expect, it } from "bun:test";
import {
  MAX_FULL_ARG_CHARS,
  approvalArgRows,
  approvalArgsNeedDetail,
  approvalCardKey,
  approvalCardMode,
  approvalFullArgs,
  cardDismissKind,
  denyReasonOf,
  hideCardKey,
} from "../src/cards/approval-card.js";

describe("approvalArgRows", () => {
  it("one row per top-level arg; long or multi-line values collapse to one clipped line", () => {
    const rows = approvalArgRows({ path: "/w/a.txt", content: `line1\nline2 ${"x".repeat(300)}` });
    expect(rows[0]).toEqual({ key: "path", value: "/w/a.txt" });
    expect(rows[1]!.key).toBe("content");
    expect(rows[1]!.value.startsWith("line1 line2 ")).toBe(true);
    expect(rows[1]!.value.endsWith("…")).toBe(true);
    expect(rows[1]!.value.length).toBe(161);
  });

  it("non-object args become a single row; nothing for null", () => {
    expect(approvalArgRows("ls -la")).toEqual([{ key: "args", value: "ls -la" }]);
    expect(approvalArgRows([1, 2])).toEqual([{ key: "args", value: "[1,2]" }]);
    expect(approvalArgRows(null)).toEqual([]);
    expect(approvalArgRows({ n: 3, o: { a: 1 } })).toEqual([{ key: "n", value: "3" }, { key: "o", value: '{"a":1}' }]);
  });

  it("the host's mask runs on every value, rows and full text alike", () => {
    const mask = (t: string) => t.replace(/sk-[a-z0-9]+/g, "[redacted]");
    expect(approvalArgRows({ h: "Bearer sk-abc123" }, mask)).toEqual([{ key: "h", value: "Bearer [redacted]" }]);
    expect(approvalFullArgs({ h: "Bearer sk-abc123" }, mask)).toContain("[redacted]");
    expect(approvalFullArgs({ h: "Bearer sk-abc123" }, mask)).not.toContain("sk-abc123");
    expect(approvalArgRows({ h: "sk-abc123" })[0]!.value).toBe("sk-abc123");
  });
});

describe("approvalFullArgs / approvalArgsNeedDetail", () => {
  it("the full text keeps what a row clips, pretty-printed", () => {
    const full = approvalFullArgs({ command: "which gh", content: `a\nb ${"x".repeat(300)}` });
    expect(full).toContain('"command": "which gh"');
    expect(full).toContain("x".repeat(300));
    expect(approvalFullArgs("ls -la")).toBe("ls -la");
    expect(approvalFullArgs(null)).toBe("");
  });

  it("a huge value is cut with a note, not sent whole", () => {
    const full = approvalFullArgs({ content: "y".repeat(MAX_FULL_ARG_CHARS * 2) });
    expect(full.length).toBeLessThan(MAX_FULL_ARG_CHARS + 100);
    expect(full).toContain("cut at");
  });

  it("detail is offered only when a row loses something", () => {
    expect(approvalArgsNeedDetail({ command: "which gh" })).toBe(false);
    expect(approvalArgsNeedDetail("ls")).toBe(false);
    expect(approvalArgsNeedDetail(null)).toBe(false);
    expect(approvalArgsNeedDetail({ a: "x".repeat(200) })).toBe(true);
    expect(approvalArgsNeedDetail({ a: "l1\nl2" })).toBe(true);
    expect(approvalArgsNeedDetail({ a: { nested: 1 } })).toBe(true);
  });
});

describe("card state", () => {
  it("keys one gate of one run; parallel gates of a run differ", () => {
    expect(approvalCardKey({ runId: "r", gateId: "g1" })).not.toBe(approvalCardKey({ runId: "r", gateId: "g2" }));
  });

  it("hiding adds the key and returns the same set when it is already hidden", () => {
    const one = hideCardKey(new Set(), "a");
    expect([...one]).toEqual(["a"]);
    expect(hideCardKey(one, "a")).toBe(one);
    expect([...hideCardKey(one, "b")]).toEqual(["a", "b"]);
  });

  it("busy wins over the deny row, which wins over the plain buttons", () => {
    expect(approvalCardMode({})).toBe("decide");
    expect(approvalCardMode({ denying: true })).toBe("deny-reason");
    expect(approvalCardMode({ denying: true, busy: "deny" })).toBe("busy");
    expect(approvalCardMode({ busy: "approve" })).toBe("busy");
  });

  it("a blank deny reason sends nothing", () => {
    expect(denyReasonOf("   ")).toBeUndefined();
    expect(denyReasonOf("  not that file ")).toBe("not that file");
  });

  it("Dismiss that decides (onDismiss) is told apart from Dismiss that only hides (onHide)", () => {
    expect(cardDismissKind({})).toBeUndefined();
    expect(cardDismissKind({ onHide: () => {} })).toBe("hide");
    expect(cardDismissKind({ onDismiss: () => {} })).toBe("dismiss");
    expect(cardDismissKind({ onHide: () => {}, onDismiss: () => {} })).toBe("dismiss");
  });
});
