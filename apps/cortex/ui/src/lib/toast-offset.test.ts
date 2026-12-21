/** Toast placement by route: top-right under the header on chat, lifted on Beacon, the bottom-right corner elsewhere. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BEACON_TOAST_BOTTOM_PX, CHAT_HEADER_FALLBACK_TOP_PX, CHAT_HEADER_TOAST_GAP_PX, HEADER_TOAST_TOP_PX, TOAST_BOTTOM_PX, toastBottomFor, toastPlacementFor, toastTopBelowHeader } from "./toast-offset.js";

describe("toastBottomFor", () => {
  test("Beacon clears its prompt bar", () => {
    expect(toastBottomFor("/")).toBe(BEACON_TOAST_BOTTOM_PX);
    expect(BEACON_TOAST_BOTTOM_PX).toBeGreaterThan(TOAST_BOTTOM_PX);
  });
  test.each(["/chat", "/lab", "/runs", "/runs/abc", "/settings"])("%s keeps the standard corner offset", (path) => {
    expect(toastBottomFor(path)).toBe(TOAST_BOTTOM_PX);
  });
});

describe("toastTopBelowHeader", () => {
  test("sits a gap under the measured chat header, so no header control is covered", () => {
    expect(toastTopBelowHeader(105)).toBe(105 + CHAT_HEADER_TOAST_GAP_PX);
    expect(toastTopBelowHeader(160.4)).toBe(161 + CHAT_HEADER_TOAST_GAP_PX);
  });
  test("falls back to a fixed offset clear of a one-row header until measured", () => {
    expect(toastTopBelowHeader(null)).toBe(CHAT_HEADER_FALLBACK_TOP_PX);
    expect(CHAT_HEADER_FALLBACK_TOP_PX).toBeGreaterThanOrEqual(105 + CHAT_HEADER_TOAST_GAP_PX);
    expect(toastTopBelowHeader(0)).toBe(CHAT_HEADER_FALLBACK_TOP_PX);
  });
  test("the gap is 8 to 12 px", () => {
    expect(CHAT_HEADER_TOAST_GAP_PX).toBeGreaterThanOrEqual(8);
    expect(CHAT_HEADER_TOAST_GAP_PX).toBeLessThanOrEqual(12);
  });
});

describe("toastPlacementFor", () => {
  test.each(["/chat", "/chat/abc", "/chat?x=1", "/autonomics", "/autonomics?agentId=bot-1", "/autonomics/bot-1"])(
    "%s: top-right, below the chat/workspace header",
    (path) => {
      expect(toastPlacementFor(path)).toEqual({
        vertical: "top",
        top: CHAT_HEADER_FALLBACK_TOP_PX,
        bottom: TOAST_BOTTOM_PX,
      });
      expect(toastPlacementFor(path, 150).top).toBe(150 + CHAT_HEADER_TOAST_GAP_PX);
    },
  );
  test("ToastContainer measures both .convo-h and .ws-header for top-right placement", () => {
    const src = readFileSync(
      resolve(import.meta.dir, "components/ToastContainer.svelte"),
      "utf8",
    );
    expect(src).toContain(".convo-h");
    expect(src).toContain(".ws-header");
  });
  test("other routes ignore the header measurement", () => {
    expect(toastPlacementFor("/runs", 150).top).toBe(HEADER_TOAST_TOP_PX);
  });
  test("Beacon: bottom-right, lifted over the prompt bar", () => {
    expect(toastPlacementFor("/")).toEqual({ vertical: "bottom", top: HEADER_TOAST_TOP_PX, bottom: BEACON_TOAST_BOTTOM_PX });
  });
  test.each(["/lab", "/runs", "/settings", "/chatty"])("%s: the standard bottom-right corner", (path) => {
    expect(toastPlacementFor(path).vertical).toBe("bottom");
    expect(toastPlacementFor(path).bottom).toBe(TOAST_BOTTOM_PX);
  });
});
