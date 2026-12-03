import { describe, expect, test } from "bun:test";
import { NO_RECEIPT_REASON, chatReceiptKey, chatReceiptRunId, chatReceiptState, holdLiveReceipt, type HeldReceipt, type ReceiptTurn } from "./chat-receipt.js";
import type { RunReceiptResult } from "./run-receipt.js";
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

describe("chatReceiptRunId + chatReceiptKey", () => {
  test("the run is the stored turn's, else the one the live stream named; none while streaming or without a run", () => {
    expect(chatReceiptRunId({ runId: "R1" })).toBe("R1");
    expect(chatReceiptRunId({ liveRunId: "R1", receipt })).toBe("R1");
    expect(chatReceiptRunId({ runId: "R1", streaming: true })).toBe("");
    expect(chatReceiptRunId({})).toBe("");
    expect(chatReceiptRunId(undefined)).toBe("");
  });

  test("the key does not follow the turn id: it names the run, and changes once when the stored row arrives", () => {
    const live = { id: 1_800_000_000_001, liveRunId: "R1", receipt };
    const storedRow = { id: 7, runId: "R1" };
    expect(chatReceiptKey(live)).toBe("R1:live");
    expect(chatReceiptKey(storedRow)).toBe("R1:stored");
    const sameRunOtherRow = { ...storedRow, id: 8 };
    expect(chatReceiptKey(sameRunOtherRow)).toBe(chatReceiptKey(storedRow));
    expect(chatReceiptKey({ runId: "R1", streaming: true })).toBe("");
    expect(chatReceiptKey({})).toBe("");
    expect(chatReceiptKey(undefined)).toBe("");
  });
});

describe("a turn that just ended: live card, then stored card, never 'loading' after a card", () => {
  const storedAnswer = { receipt: { ...receipt, verdict: "partially-grounded" }, signature: "valid" as const, redacted: false };
  /** What the section draws at each step, holding the live receipt the way the component does. */
  const sequence = (steps: readonly { turn: ReceiptTurn; fetched?: RunReceiptResult; failed?: boolean }[]): string[] => {
    let held: HeldReceipt | undefined;
    return steps.map(({ turn, fetched, failed }) => {
      held = holdLiveReceipt(held, turn);
      const s = chatReceiptState(turn, fetched, failed === true, held);
      return s.kind === "receipt" ? s.source : s.kind;
    });
  };
  const streaming = { streaming: true };
  const ended = { liveRunId: "R1", receipt }; // StreamCompleted: the live turn names its run and carries the receipt
  const storedRow = { runId: "R1" }; // the server's row replaced it: another turn id, no live receipt

  test("the stored row arrives before the route answered: the live card stays until the stored copy is in", () => {
    expect(sequence([{ turn: streaming }, { turn: ended }, { turn: storedRow }, { turn: storedRow, fetched: storedAnswer }])).toEqual(["none", "live", "live", "stored"]);
  });

  test("the route answered before the stored row arrived: stored card straight after the live one", () => {
    expect(sequence([{ turn: ended }, { turn: ended, fetched: storedAnswer }, { turn: storedRow, fetched: storedAnswer }])).toEqual(["live", "stored", "stored"]);
  });

  test("the route has no copy or broke: the live card stays, still never valid", () => {
    expect(sequence([{ turn: ended }, { turn: storedRow, fetched: { receipt: null } }, { turn: storedRow, failed: true }])).toEqual(["live", "live", "live"]);
    const held = holdLiveReceipt(undefined, ended);
    const s = chatReceiptState(storedRow, undefined, false, held);
    expect(s.kind === "receipt" ? s.signature : "x").toBeUndefined();
  });

  test("a held receipt belongs to its run: another turn's stored row loads, it does not borrow the card", () => {
    const held = holdLiveReceipt(undefined, ended);
    expect(held).toEqual({ runId: "R1", receipt });
    expect(chatReceiptState({ runId: "R2" }, undefined, false, held)).toEqual({ kind: "loading" });
    // A turn with no receipt of its own leaves the held one as it is.
    expect(holdLiveReceipt(held, { runId: "R2" })).toBe(held);
    expect(holdLiveReceipt(held, ended)).toBe(held);
  });

  test("a reloaded turn nobody showed a card for still loads first", () => {
    expect(sequence([{ turn: storedRow }, { turn: storedRow, fetched: storedAnswer }])).toEqual(["loading", "stored"]);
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
