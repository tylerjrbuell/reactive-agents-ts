/** Toast placement by route: bottom-right across all routes (Beacon clears its prompt bar, Chat/Autonomics clear the status bar without covering Inspector tabs). */
import { describe, expect, test } from "bun:test";
import {
  BEACON_TOAST_BOTTOM_PX,
  CHAT_HEADER_FALLBACK_TOP_PX,
  CHAT_HEADER_TOAST_GAP_PX,
  CHAT_TOAST_BOTTOM_PX,
  HEADER_TOAST_TOP_PX,
  TOAST_BOTTOM_PX,
  TOAST_CLEARANCE_PX,
  chatToastAnchor,
  toastBottomFor,
  toastPlacementFor,
  toastTopBelowHeader,
} from "./toast-offset.js";

describe("toastBottomFor", () => {
  test("Beacon clears its prompt bar", () => {
    expect(toastBottomFor("/")).toBe(BEACON_TOAST_BOTTOM_PX);
    expect(BEACON_TOAST_BOTTOM_PX).toBeGreaterThan(TOAST_BOTTOM_PX);
  });
  test.each(["/chat", "/chat/abc", "/autonomics", "/autonomics?agentId=bot-1"])(
    "%s clears the bottom status bar so Inspector tabs stay uncovered",
    (path) => {
      expect(toastBottomFor(path)).toBe(CHAT_TOAST_BOTTOM_PX);
      expect(CHAT_TOAST_BOTTOM_PX).toBeGreaterThan(TOAST_BOTTOM_PX);
    },
  );
  test.each(["/lab", "/runs", "/runs/abc", "/settings"])("%s keeps the standard corner offset", (path) => {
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
    "%s: bottom-right above the status bar, never covering Inspector tabs",
    (path) => {
      expect(toastPlacementFor(path)).toEqual({
        vertical: "bottom",
        top: HEADER_TOAST_TOP_PX,
        bottom: CHAT_TOAST_BOTTOM_PX,
      });
    },
  );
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

describe("chatToastAnchor", () => {
  test("1024, Inspector closed: stack sits above the composer", () => {
    const a = chatToastAnchor("/chat", { viewportWidth: 1024, viewportHeight: 768, composerTop: 626, inspectorLeft: null });
    expect(a.bottom).toBe(768 - 626 + TOAST_CLEARANCE_PX);
    expect(a.right).toBeNull();
  });
  test("1440, Inspector open: stack is above the composer and left of the Inspector", () => {
    const a = chatToastAnchor("/chat", { viewportWidth: 1440, viewportHeight: 900, composerTop: 790, inspectorLeft: 1040 });
    expect(a.bottom).toBe(900 - 790 + TOAST_CLEARANCE_PX);
    expect(a.right).toBe(1440 - 1040 + TOAST_CLEARANCE_PX);
  });
  test("not measured yet: the route default", () => {
    const a = chatToastAnchor("/chat", { viewportWidth: 1440, viewportHeight: 900, composerTop: null, inspectorLeft: null });
    expect(a).toEqual({ bottom: CHAT_TOAST_BOTTOM_PX, right: null });
  });
  test("narrow screens keep the Toaster's full-width rule", () => {
    const a = chatToastAnchor("/chat", { viewportWidth: 600, viewportHeight: 800, composerTop: 700, inspectorLeft: 300 });
    expect(a).toEqual({ bottom: CHAT_TOAST_BOTTOM_PX, right: null });
  });
});
