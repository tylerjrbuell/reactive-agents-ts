import { beforeEach, describe, expect, test } from "bun:test";
import { clearStoredReceipts, storedReceiptOf } from "./answer-flag.js";
import type { RunReceiptResult } from "./run-receipt.js";

const receipt = { verdict: "ungrounded" };
const found: RunReceiptResult = { receipt, signature: "unsigned", redacted: false };

describe("storedReceiptOf", () => {
  beforeEach(() => clearStoredReceipts());

  test("reads a run once: the second ask is answered from what was kept", async () => {
    let reads = 0;
    const read = async () => (reads++, found);
    expect(await storedReceiptOf("r1", read)).toBe(receipt);
    expect(await storedReceiptOf("r1", read)).toBe(receipt);
    expect(reads).toBe(1);
  });

  test("overlapping asks for one run share one request", async () => {
    let reads = 0;
    const read = async () => (reads++, found);
    await Promise.all([storedReceiptOf("r1", read), storedReceiptOf("r1", read)]);
    expect(reads).toBe(1);
  });

  test("a run with no receipt yet is asked again, never remembered as none", async () => {
    let reads = 0;
    const read = async (): Promise<RunReceiptResult> => (reads++ === 0 ? { receipt: null } : found);
    expect(await storedReceiptOf("r1", read)).toBeNull();
    expect(await storedReceiptOf("r1", read)).toBe(receipt);
    expect(reads).toBe(2);
  });

  test("a failed read rejects and keeps nothing", async () => {
    let reads = 0;
    const read = async (): Promise<RunReceiptResult> => {
      if (reads++ === 0) return Promise.reject(new Error("down"));
      return found;
    };
    await expect(storedReceiptOf("r1", read)).rejects.toThrow("down");
    expect(await storedReceiptOf("r1", read)).toBe(receipt);
  });
});
