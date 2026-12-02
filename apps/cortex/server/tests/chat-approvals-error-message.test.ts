// Run: bun test apps/cortex/server/tests/chat-approvals-error-message.test.ts --timeout 15000
//
// A failed approve with an empty error message used to reach the chat UI as `{ error: "" }`, so
// the card showed nothing. The failure message now always has text.
import { describe, expect, it } from "bun:test";
import { errorMessage, FALLBACK_RESUME_ERROR } from "../services/chat-approvals.js";

describe("chat approvals errorMessage", () => {
  it("keeps a real message", () => {
    expect(errorMessage(new Error("model offline"))).toBe("model offline");
    expect(errorMessage("plain string")).toBe("plain string");
  });

  it("falls back when the message is empty or blank", () => {
    expect(errorMessage(new Error(""))).toBe(FALLBACK_RESUME_ERROR);
    expect(errorMessage(new Error("   "))).toBe(FALLBACK_RESUME_ERROR);
    expect(errorMessage("")).toBe(FALLBACK_RESUME_ERROR);
  });
});
