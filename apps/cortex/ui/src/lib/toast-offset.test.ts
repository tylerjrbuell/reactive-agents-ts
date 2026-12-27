/** Toast placement by route: bottom-right across all routes (lifted above composer and left of open Inspector on chat/autonomics so header and first message stay clear). */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
    "%s: bottom-right (lifted above composer and left of open Inspector so header/first message stay clear)",
    (path) => {
      expect(toastPlacementFor(path)).toEqual({
        vertical: "bottom",
        top: HEADER_TOAST_TOP_PX,
        bottom: CHAT_TOAST_BOTTOM_PX,
      });
    },
  );
  test("other routes dock bottom-right with standard corner offset", () => {
    expect(toastPlacementFor("/runs", 150).vertical).toBe("bottom");
    expect(toastPlacementFor("/runs", 150).bottom).toBe(TOAST_BOTTOM_PX);
  });
  test("Beacon: bottom-right above prompt bar", () => {
    expect(toastPlacementFor("/")).toEqual({
      vertical: "bottom",
      top: HEADER_TOAST_TOP_PX,
      bottom: BEACON_TOAST_BOTTOM_PX,
    });
  });
  test.each(["/lab", "/runs", "/settings", "/chatty"])("%s: bottom-right standard offset", (path) => {
    expect(toastPlacementFor(path).vertical).toBe("bottom");
    expect(toastPlacementFor(path).bottom).toBe(TOAST_BOTTOM_PX);
  });
});

describe("ToastContainer wiring", () => {
  test("passes vertical={placement.vertical} and top={placement.top} to Toaster", () => {
    const src = readFileSync(join(import.meta.dir, "components/ToastContainer.svelte"), "utf8");
    expect(src).toContain("vertical={placement.vertical}");
    expect(src).toContain("top={placement.top}");
  });
});

describe("chatToastAnchor", () => {
  test("1024, Inspector closed: stack sits above the composer", () => {
    const a = chatToastAnchor("/chat", { viewportWidth: 1024, viewportHeight: 768, composerTop: 626, inspectorLeft: null });
    expect(a.bottom).toBe(768 - 626 + TOAST_CLEARANCE_PX);
    expect(a.right).toBeNull();
  });
  test("1280x720, Inspector open: stack is above the composer and left of the Inspector", () => {
    const a = chatToastAnchor("/chat", { viewportWidth: 1280, viewportHeight: 720, composerTop: 610, inspectorLeft: 900 });
    expect(a.bottom).toBe(720 - 610 + TOAST_CLEARANCE_PX);
    expect(a.right).toBe(1280 - 900 + TOAST_CLEARANCE_PX);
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
