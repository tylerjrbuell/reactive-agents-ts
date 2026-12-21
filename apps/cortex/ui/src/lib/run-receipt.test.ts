import { describe, expect, test } from "bun:test";
import { RUN_RECEIPT_EVENT, fetchRunReceipt, receiptReloadKey, shouldFetchRunReceipt } from "./run-receipt.js";

const receipt = { verdict: "tool-grounded", confidence: 0.8 };
const json = (body: unknown, status = 200) => async (): Promise<Response> => new Response(JSON.stringify(body), { status });

describe("fetchRunReceipt", () => {
  test("reads the receipt route and returns the receipt with the server's signature state", async () => {
    let url = "";
    const ok = async (u: string): Promise<Response> => {
      url = u;
      return new Response(JSON.stringify({ receipt, signature: "valid" }));
    };
    expect(await fetchRunReceipt("R 1", ok)).toEqual({ receipt, signature: "valid", redacted: false });
    expect(url).toEndWith("/api/runs/R%201/receipt");
    expect(await fetchRunReceipt("R1", json({ receipt, signature: "invalid" }))).toEqual({ receipt, signature: "invalid", redacted: false });
    expect(await fetchRunReceipt("R1", json({ receipt, signature: "unsigned" }))).toEqual({ receipt, signature: "unsigned", redacted: false });
  });

  test("the route's reason 'redacted' is carried: the stored copy had a secret value removed", async () => {
    expect(await fetchRunReceipt("R1", json({ receipt, signature: "invalid", reason: "redacted" }))).toEqual({ receipt, signature: "invalid", redacted: true });
  });

  test("a run with no receipt (200, receipt null) and an unknown run (404) both read 'no receipt', not an error", async () => {
    expect(await fetchRunReceipt("R1", json({ receipt: null, reason: "no-receipt" }))).toEqual({ receipt: null });
    expect(await fetchRunReceipt("R1", json({ error: "Run not found", code: "run-not-found" }, 404))).toEqual({ receipt: null });
  });

  test("a signature state the server did not name is never shown as valid", async () => {
    expect(await fetchRunReceipt("R1", json({ receipt }))).toEqual({ receipt, signature: "unchecked", redacted: false });
    expect(await fetchRunReceipt("R1", json({ receipt, signature: "trusted" }))).toEqual({ receipt, signature: "unchecked", redacted: false });
  });

  test("a body without a receipt object reads as none; a server error throws", async () => {
    expect(await fetchRunReceipt("R1", json({ signature: "valid" }))).toEqual({ receipt: null });
    await expect(fetchRunReceipt("R1", json("x", 500))).rejects.toThrow("500");
  });
});

describe("receiptReloadKey", () => {
  test("changes when the status changes or a receipt event arrives, and not for other events", () => {
    const a = receiptReloadKey("live", [{ type: "AgentStarted" }]);
    expect(receiptReloadKey("live", [{ type: "AgentStarted" }, { type: "ToolCallCompleted" }])).toBe(a);
    expect(receiptReloadKey("completed", [{ type: "AgentStarted" }])).not.toBe(a);
    const done = receiptReloadKey("completed", [{ type: "AgentCompleted" }]);
    expect(receiptReloadKey("completed", [{ type: "AgentCompleted" }, { type: RUN_RECEIPT_EVENT }])).not.toBe(done);
  });
});

describe("shouldFetchRunReceipt", () => {
  test("skips empty runId and active/in-progress runs with no receipt event yet", () => {
    expect(shouldFetchRunReceipt("", "completed:0")).toBe(false);
    expect(shouldFetchRunReceipt("  ", "completed:0")).toBe(false);
    expect(shouldFetchRunReceipt("R1", "live:0")).toBe(false);
    expect(shouldFetchRunReceipt("R1", "running:0")).toBe(false);
    expect(shouldFetchRunReceipt("R1", "pending:0")).toBe(false);
    expect(shouldFetchRunReceipt("R1", "queued:0")).toBe(false);
    expect(shouldFetchRunReceipt("R1", "in_progress:0")).toBe(false);
  });

  test("fetches for terminal runs or whenever a RunReceiptRecorded event has arrived", () => {
    expect(shouldFetchRunReceipt("R1", "completed:0")).toBe(true);
    expect(shouldFetchRunReceipt("R1", "failed:0")).toBe(true);
    expect(shouldFetchRunReceipt("R1", "cancelled:0")).toBe(true);
    expect(shouldFetchRunReceipt("R1", "live:1")).toBe(true);
    expect(shouldFetchRunReceipt("R1")).toBe(true);
  });
});
