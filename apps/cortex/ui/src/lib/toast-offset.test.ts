/** Toast placement by route: top-right under the header on chat, lifted on Beacon, the bottom-right corner elsewhere. */
import { describe, expect, test } from "bun:test";
import { BEACON_TOAST_BOTTOM_PX, HEADER_TOAST_TOP_PX, TOAST_BOTTOM_PX, toastBottomFor, toastPlacementFor } from "./toast-offset.js";

describe("toastBottomFor", () => {
  test("Beacon clears its prompt bar", () => {
    expect(toastBottomFor("/")).toBe(BEACON_TOAST_BOTTOM_PX);
    expect(BEACON_TOAST_BOTTOM_PX).toBeGreaterThan(TOAST_BOTTOM_PX);
  });
  test.each(["/chat", "/lab", "/runs", "/runs/abc", "/settings"])("%s keeps the standard corner offset", (path) => {
    expect(toastBottomFor(path)).toBe(TOAST_BOTTOM_PX);
  });
});

describe("toastPlacementFor", () => {
  test.each(["/chat", "/chat/abc", "/chat?x=1"])("%s: top-right, below the app header", (path) => {
    expect(toastPlacementFor(path)).toEqual({ vertical: "top", top: HEADER_TOAST_TOP_PX, bottom: TOAST_BOTTOM_PX });
  });
  test("Beacon: bottom-right, lifted over the prompt bar", () => {
    expect(toastPlacementFor("/")).toEqual({ vertical: "bottom", top: HEADER_TOAST_TOP_PX, bottom: BEACON_TOAST_BOTTOM_PX });
  });
  test.each(["/lab", "/runs", "/settings", "/chatty"])("%s: the standard bottom-right corner", (path) => {
    expect(toastPlacementFor(path).vertical).toBe("bottom");
    expect(toastPlacementFor(path).bottom).toBe(TOAST_BOTTOM_PX);
  });
});
