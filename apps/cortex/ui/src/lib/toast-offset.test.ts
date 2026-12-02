/** Toast placement: the corner everywhere, lifted only on Beacon, whose prompt bar holds the Run button. */
import { describe, expect, test } from "bun:test";
import { BEACON_TOAST_BOTTOM_PX, TOAST_BOTTOM_PX, toastBottomFor } from "./toast-offset.js";

describe("toastBottomFor", () => {
  test("Beacon clears its prompt bar", () => {
    expect(toastBottomFor("/")).toBe(BEACON_TOAST_BOTTOM_PX);
    expect(BEACON_TOAST_BOTTOM_PX).toBeGreaterThan(TOAST_BOTTOM_PX);
  });
  test.each(["/chat", "/lab", "/runs", "/runs/abc", "/settings"])("%s keeps the standard corner offset", (path) => {
    expect(toastBottomFor(path)).toBe(TOAST_BOTTOM_PX);
  });
});
