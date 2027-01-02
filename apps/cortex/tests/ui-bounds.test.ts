/**
 * Cortex UI layout bounds: headless Chromium against the built UI in two populated states (toast stack, Inspector
 * open) at 1280x720 and 1440x900. Geometry only (getBoundingClientRect, scrollWidth, elementFromPoint), no pixel diffs.
 * Details and the decision rule: `scripts/ui-bounds/run.ts`.
 *
 * Skips with a message when no Chromium is installed, unless `CORTEX_UI_BOUNDS_REQUIRE=1` (CI sets it): then a missing
 * Chromium, a missing or stale `ui/build` and any violation all fail.
 */
import { describe, expect, test } from "bun:test";
import { builtUiProblem, chromiumAvailable, runUiBoundsCheck, VIEWPORTS } from "../scripts/ui-bounds/run.js";

const required = process.env.CORTEX_UI_BOUNDS_REQUIRE === "1";
const haveChromium = chromiumAvailable();

describe("Cortex UI bounds (headless Chromium, populated states)", () => {
  if (!haveChromium && !required) {
    test("skipped: no Chromium installed (install: bunx playwright-core install chromium; set CORTEX_UI_BOUNDS_REQUIRE=1 to make this fail)", () => {
      console.warn("[ui-bounds] skipped: Chromium not installed. Run `bunx playwright-core install chromium`.");
    });
    return;
  }

  test("Chromium is installed", () => {
    expect(haveChromium).toBe(true);
  });

  test("the built UI is current", () => {
    expect(builtUiProblem()).toBeUndefined();
  });

  test(
    "no layout violations in toast-stack, Inspector-open, and empty-chat-inspector states at 1280x720 and 1440x900",
    async () => {
      const result = await runUiBoundsCheck();
      console.log(`[ui-bounds] ${result.assertions} assertions`, result.perCell);
      expect(result.failures).toEqual([]);
      // Every state ran at every viewport (a silently empty run must not pass).
      expect(Object.keys(result.perCell)).toHaveLength(VIEWPORTS.length * 3);
      expect(result.assertions).toBeGreaterThan(0);
    },
    240_000,
  );
});
