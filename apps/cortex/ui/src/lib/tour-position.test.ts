import { describe, expect, test } from "bun:test";
import {
  computeSpotlightRect,
  computeTourCardPosition,
  isValidTargetRect,
  type TourRect,
} from "./tour-position.js";

const CARD = { width: 340, height: 220 };
const DESKTOP = { width: 1440, height: 900 };
const COMPACT = { width: 1024, height: 768 };

describe("isValidTargetRect", () => {
  test("accepts positive finite rects", () => {
    expect(isValidTargetRect({ left: 0, top: 38, width: 48, height: 862 })).toBe(true);
  });

  test("rejects null, undefined, zero-size, negative, and NaN rects", () => {
    expect(isValidTargetRect(null)).toBe(false);
    expect(isValidTargetRect(undefined)).toBe(false);
    expect(isValidTargetRect({ left: 10, top: 10, width: 0, height: 40 })).toBe(false);
    expect(isValidTargetRect({ left: 10, top: 10, width: 40, height: 0 })).toBe(false);
    expect(isValidTargetRect({ left: 0, top: 0, width: 0, height: 0 })).toBe(false);
    expect(isValidTargetRect({ left: 10, top: 10, width: -5, height: 40 })).toBe(false);
    expect(isValidTargetRect({ left: Number.NaN, top: 10, width: 40, height: 40 })).toBe(false);
  });
});

describe("computeSpotlightRect", () => {
  test("expands around target by padding and clamps to viewport bounds", () => {
    const rail: TourRect = { left: 0, top: 38, width: 48, height: 862 };
    expect(computeSpotlightRect(rail, DESKTOP, 6)).toEqual({
      left: 0,
      top: 32,
      width: 54,
      height: 868,
    });

    const middle: TourRect = { left: 100, top: 200, width: 120, height: 40 };
    expect(computeSpotlightRect(middle, DESKTOP, 6)).toEqual({
      left: 94,
      top: 194,
      width: 132,
      height: 52,
    });

    const topRight: TourRect = { left: 1410, top: 2, width: 28, height: 28 };
    expect(computeSpotlightRect(topRight, DESKTOP, 6)).toEqual({
      left: 1404,
      top: 0,
      width: 36,
      height: 36,
    });
  });
});

describe("computeTourCardPosition", () => {
  test("places card to the right of left-edge targets", () => {
    const target: TourRect = { left: 6, top: 50, width: 36, height: 34 };
    const pos = computeTourCardPosition(target, CARD, DESKTOP, { preferred: "right" });
    expect(pos.placement).toBe("right");
    expect(pos.left).toBeGreaterThan(target.left + target.width);
    expect(pos.left + CARD.width).toBeLessThanOrEqual(DESKTOP.width - 12);
    expect(pos.top).toBeGreaterThanOrEqual(12);
    expect(pos.top + CARD.height).toBeLessThanOrEqual(DESKTOP.height - 12);
  });

  test("places card below top-edge targets and clamps horizontally", () => {
    const searchBar: TourRect = { left: 1180, top: 6, width: 120, height: 26 };
    const pos = computeTourCardPosition(searchBar, CARD, COMPACT, { preferred: "bottom" });
    expect(pos.placement).toBe("bottom");
    expect(pos.top).toBeGreaterThan(searchBar.top + searchBar.height);
    expect(pos.left).toBeGreaterThanOrEqual(12);
    expect(pos.left + CARD.width).toBeLessThanOrEqual(COMPACT.width - 12);
  });

  test("places card to the left when right side lacks space", () => {
    const rightEdge: TourRect = { left: 1380, top: 400, width: 48, height: 48 };
    const pos = computeTourCardPosition(rightEdge, CARD, DESKTOP, { preferred: "right" });
    expect(pos.placement).toBe("left");
    expect(pos.left + CARD.width).toBeLessThan(rightEdge.left);
    expect(pos.left).toBeGreaterThanOrEqual(12);
  });

  test("places card above bottom-edge targets when below lacks space", () => {
    const bottomLeft: TourRect = { left: 6, top: 820, width: 36, height: 34 };
    const pos = computeTourCardPosition(bottomLeft, CARD, DESKTOP, { preferred: "bottom" });
    expect(pos.placement).toBe("top");
    expect(pos.top + CARD.height).toBeLessThan(bottomLeft.top);
    expect(pos.top).toBeGreaterThanOrEqual(12);
  });

  test("strictly clamps tall activity rail card inside 1024x768 viewport", () => {
    const fullRail: TourRect = { left: 0, top: 38, width: 48, height: 730 };
    const pos = computeTourCardPosition(fullRail, CARD, COMPACT, { preferred: "right" });
    expect(pos.placement).toBe("right");
    expect(pos.left).toBeGreaterThanOrEqual(12);
    expect(pos.top).toBeGreaterThanOrEqual(12);
    expect(pos.left + CARD.width).toBeLessThanOrEqual(COMPACT.width - 12);
    expect(pos.top + CARD.height).toBeLessThanOrEqual(COMPACT.height - 12);
  });

  test("falls back to centered viewport position for null or zero-rect targets", () => {
    const centered = computeTourCardPosition(null, CARD, DESKTOP);
    expect(centered.placement).toBe("center");
    expect(centered.left).toBe(Math.round((DESKTOP.width - CARD.width) / 2));
    expect(centered.top).toBe(Math.round((DESKTOP.height - CARD.height) / 2));

    const zero = computeTourCardPosition({ left: 0, top: 0, width: 0, height: 0 }, CARD, COMPACT);
    expect(zero.placement).toBe("center");
    expect(zero.left).toBe(Math.round((COMPACT.width - CARD.width) / 2));
    expect(zero.top).toBe(Math.round((COMPACT.height - CARD.height) / 2));
  });
});
