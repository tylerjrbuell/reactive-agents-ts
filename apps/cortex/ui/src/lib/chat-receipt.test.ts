import { describe, expect, test } from "bun:test";
import { NO_RECEIPT_REASON, chatReceiptKey, chatReceiptState } from "./chat-receipt.js";
import { completionEnding } from "./turn-ending.js";

const receipt = { verdict: "tool-grounded", confidence: 0.8, signature: { alg: "ed25519", publicKey: "{}", sig: "s" } };

describe("chatReceiptState", () => {
  test("a live turn shows the receipt its stream carried, with no signature state of its own", () => {
    const s = chatReceiptState({ runId: "R1", receipt }, undefined);
    expect(s).toEqual({ kind: "receipt", receipt, redacted: false, source: "live" });
    expect("signature" in s).toBe(false);
  });

  test("once the route answered, the stored copy and the server's check win over the live copy", () => {
    const stored = { ...receipt, verdict: "partially-grounded" };
    expect(chatReceiptState({ runId: "R1", receipt }, { receipt: stored, signature: "valid", redacted: false })).toEqual({
      kind: "receipt",
      receipt: stored,
      signature: "valid",
      redacted: false,
      source: "stored",
    });
  });

  test("a reloaded turn (no live receipt) loads, then shows the stored copy with the route's signature state", () => {
    expect(chatReceiptState({ runId: "R1" }, undefined)).toEqual({ kind: "loading" });
    expect(chatReceiptState({ runId: "R1" }, { receipt, signature: "invalid", redacted: true })).toMatchObject({ kind: "receipt", source: "stored", signature: "invalid", redacted: true });
  });

  test("no state ever carries 'valid' unless the route said so", () => {
    const cases = [
      chatReceiptState({ runId: "R1", receipt }, undefined),
      chatReceiptState({ runId: "R1", receipt }, { receipt: null }),
      chatReceiptState({ runId: "R1", receipt }, undefined, true),
      chatReceiptState({ runId: "R1" }, { receipt, signature: "unchecked", redacted: false }),
    ];
    for (const s of cases) expect(s.kind === "receipt" ? s.signature : undefined).not.toBe("valid");
  });

  test("a turn with no receipt says why", () => {
    expect(chatReceiptState(undefined, undefined)).toEqual({ kind: "none", reason: NO_RECEIPT_REASON.noTurn });
    expect(chatReceiptState({ streaming: true, runId: "R1" }, undefined)).toEqual({ kind: "none", reason: NO_RECEIPT_REASON.streaming });
    // A direct reply (non-streamed `chat()` turn, or a direct-llm turn) starts no run.
    expect(chatReceiptState({}, undefined)).toEqual({ kind: "none", reason: NO_RECEIPT_REASON.noRun });
    // The route said 404: an older turn, a paused or stopped run.
    expect(chatReceiptState({ runId: "R1" }, { receipt: null })).toEqual({ kind: "none", reason: NO_RECEIPT_REASON.notStored });
    // The request broke: still a reason, not an error state.
    expect(chatReceiptState({ runId: "R1" }, undefined, true)).toEqual({ kind: "none", reason: NO_RECEIPT_REASON.notStored });
  });

  test("a turn that continued an earlier run says the receipt is the last run's", () => {
    const s = chatReceiptState({ runId: "R1-cont-0a1b2c3d", continuedFrom: "R1" }, { receipt, signature: "unsigned", redacted: false });
    expect(s.kind === "receipt" && s.note).toContain("last run of the turn");
    const plain = chatReceiptState({ runId: "R1" }, { receipt, signature: "unsigned", redacted: false });
    expect(plain.kind === "receipt" && "note" in plain).toBe(false);
  });
});

describe("chatReceiptKey", () => {
  test("names the turn and run once the run ended; empty while streaming or without a run", () => {
    expect(chatReceiptKey({ id: 4, runId: "R1" })).toBe("4:R1");
    expect(chatReceiptKey({ id: 4, runId: "R1", streaming: true })).toBe("");
    expect(chatReceiptKey({ id: 4 })).toBe("");
    expect(chatReceiptKey(undefined)).toBe("");
  });
});

describe("completionEnding: the live turn's receipt", () => {
  test("a terminal completion carries its receipt; a paused one and a receipt-less one carry none", () => {
    expect(completionEnding({ _tag: "StreamCompleted", success: true, output: "ok", receipt }).receipt).toEqual(receipt);
    expect("receipt" in completionEnding({ _tag: "StreamCompleted", status: "awaiting-approval", receipt })).toBe(false);
    expect("receipt" in completionEnding({ _tag: "StreamCompleted", success: true, output: "ok" })).toBe(false);
    expect("receipt" in completionEnding({ _tag: "StreamCompleted", success: true, output: "ok", receipt: "x" })).toBe(false);
  });
});
