/**
 * Pure geometry helpers for the Cortex spotlight onboarding tour.
 * Computes the padded spotlight cutout rect and a smart viewport-clamped
 * popover card position with a centered fallback for missing/zero-rect targets.
 */

export interface TourRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface TourViewport {
  readonly width: number;
  readonly height: number;
}

export interface TourSize {
  readonly width: number;
  readonly height: number;
}

export type TourSide = "right" | "bottom" | "left" | "top";
export type TourPlacement = TourSide | "center";

export interface TourCardPosition {
  readonly placement: TourPlacement;
  readonly left: number;
  readonly top: number;
}

export interface TourPositionOptions {
  readonly padding?: number;
  readonly gap?: number;
  readonly margin?: number;
  readonly preferred?: TourSide;
}

const DEFAULT_PADDING = 6;
const DEFAULT_GAP = 14;
const DEFAULT_MARGIN = 12;
const SIDE_ORDER: readonly TourSide[] = ["right", "bottom", "left", "top"];

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

/** Return true only when a target bounding rect is finite and visibly sized. */
export function isValidTargetRect(rect: TourRect | null | undefined): rect is TourRect {
  if (!rect) return false;
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

/** Expand a target rect by `padding` and clamp it inside the viewport. */
export function computeSpotlightRect(
  target: TourRect,
  viewport: TourViewport,
  padding: number = DEFAULT_PADDING,
): TourRect {
  const pad = Math.max(0, padding);
  const rawLeft = target.left - pad;
  const rawTop = target.top - pad;
  const rawRight = target.left + target.width + pad;
  const rawBottom = target.top + target.height + pad;

  const left = Math.round(clamp(rawLeft, 0, viewport.width));
  const top = Math.round(clamp(rawTop, 0, viewport.height));
  const right = Math.round(clamp(rawRight, 0, viewport.width));
  const bottom = Math.round(clamp(rawBottom, 0, viewport.height));

  return {
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function fitsOnSide(side: TourSide, space: Record<TourSide, number>, card: TourSize, gap: number, margin: number): boolean {
  if (side === "right" || side === "left") {
    return space[side] >= card.width + gap + margin;
  }
  return space[side] >= card.height + gap + margin;
}

const OPPOSITE_SIDE: Record<TourSide, TourSide> = {
  right: "left",
  left: "right",
  bottom: "top",
  top: "bottom",
};

function candidateOrder(preferred?: TourSide): readonly TourSide[] {
  if (!preferred) return SIDE_ORDER;
  const opp = OPPOSITE_SIDE[preferred];
  return [preferred, opp, ...SIDE_ORDER.filter((s) => s !== preferred && s !== opp)];
}

/**
 * Pick the best side around `target` and return clamped top/left coordinates
 * so the tour card stays strictly inside the viewport.
 */
export function computeTourCardPosition(
  target: TourRect | null | undefined,
  cardSize: TourSize,
  viewport: TourViewport,
  options: TourPositionOptions = {},
): TourCardPosition {
  const padding = options.padding ?? DEFAULT_PADDING;
  const gap = options.gap ?? DEFAULT_GAP;
  const margin = options.margin ?? DEFAULT_MARGIN;

  const maxLeft = Math.max(margin, viewport.width - cardSize.width - margin);
  const maxTop = Math.max(margin, viewport.height - cardSize.height - margin);

  if (!isValidTargetRect(target)) {
    return {
      placement: "center",
      left: Math.round(clamp((viewport.width - cardSize.width) / 2, margin, maxLeft)),
      top: Math.round(clamp((viewport.height - cardSize.height) / 2, margin, maxTop)),
    };
  }

  const spot = computeSpotlightRect(target, viewport, padding);
  const space: Record<TourSide, number> = {
    right: viewport.width - (spot.left + spot.width),
    bottom: viewport.height - (spot.top + spot.height),
    left: spot.left,
    top: spot.top,
  };

  const candidates = candidateOrder(options.preferred);

  let chosen: TourSide | null = null;
  for (const side of candidates) {
    if (fitsOnSide(side, space, cardSize, gap, margin)) {
      chosen = side;
      break;
    }
  }

  if (!chosen) {
    chosen = candidates.reduce((best, side) => {
      const bestScore = best === "right" || best === "left" ? space[best] - cardSize.width : space[best] - cardSize.height;
      const sideScore = side === "right" || side === "left" ? space[side] - cardSize.width : space[side] - cardSize.height;
      return sideScore > bestScore ? side : best;
    }, candidates[0]!);
  }

  let rawLeft: number;
  let rawTop: number;
  const centerX = spot.left + spot.width / 2;
  const centerY = spot.top + spot.height / 2;

  switch (chosen) {
    case "right":
      rawLeft = spot.left + spot.width + gap;
      rawTop = centerY - cardSize.height / 2;
      break;
    case "left":
      rawLeft = spot.left - gap - cardSize.width;
      rawTop = centerY - cardSize.height / 2;
      break;
    case "bottom":
      rawLeft = centerX - cardSize.width / 2;
      rawTop = spot.top + spot.height + gap;
      break;
    case "top":
      rawLeft = centerX - cardSize.width / 2;
      rawTop = spot.top - gap - cardSize.height;
      break;
  }

  return {
    placement: chosen,
    left: Math.round(clamp(rawLeft, margin, maxLeft)),
    top: Math.round(clamp(rawTop, margin, maxTop)),
  };
}
