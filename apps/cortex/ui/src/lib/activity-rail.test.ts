import { describe, expect, test } from "bun:test";
import {
  ACTIVITY_RAIL_EXPANDED_KEY,
  ACTIVITY_RAIL_ITEMS,
  ACTIVITY_RAIL_SETTINGS,
  AUTONOMICS_LABEL,
  hasLeftSidebar,
  isActivityItemActive,
  readActivityRailExpanded,
  routeSectionLabel,
  toggleActivityRailExpanded,
  writeActivityRailExpanded,
} from "./activity-rail.js";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    snapshot() {
      return Object.fromEntries(data.entries());
    },
  };
}

describe("activity-rail", () => {
  test("exposes expected primary items and pinned settings item", () => {
    expect(ACTIVITY_RAIL_ITEMS.map((i) => i.label)).toEqual(["Chat", AUTONOMICS_LABEL, "Runs", "Lab", "Evals", "Beacon"]);
    expect(ACTIVITY_RAIL_SETTINGS.label).toBe("Settings");
    expect(ACTIVITY_RAIL_SETTINGS.href).toBe("/settings");
  });

  test("matches active routes cleanly including nested /run/:id", () => {
    expect(isActivityItemActive("/", "/")).toBe(true);
    expect(isActivityItemActive("/chat", "/")).toBe(false);
    expect(isActivityItemActive("/chat", "/chat")).toBe(true);
    expect(isActivityItemActive("/chat/abc", "/chat")).toBe(true);
    expect(isActivityItemActive("/autonomics", "/autonomics")).toBe(true);
    expect(isActivityItemActive("/autonomics/ops", "/autonomics")).toBe(true);
    expect(isActivityItemActive("/runs", "/runs")).toBe(true);
    expect(isActivityItemActive("/run/xyz", "/runs")).toBe(true);
    expect(isActivityItemActive("/lab", "/lab")).toBe(true);
    expect(isActivityItemActive("/evals", "/evals")).toBe(true);
    expect(isActivityItemActive("/settings", "/settings")).toBe(true);
    expect(isActivityItemActive("/inbox", "/chat")).toBe(false);
  });

  test("scopes the left sidebar strictly to /chat and /autonomics", () => {
    expect(hasLeftSidebar("/chat")).toBe(true);
    expect(hasLeftSidebar("/chat?session=abc")).toBe(true);
    expect(hasLeftSidebar("/autonomics")).toBe(true);
    expect(hasLeftSidebar("/runs")).toBe(false);
    expect(hasLeftSidebar("/lab")).toBe(false);
    expect(hasLeftSidebar("/evals")).toBe(false);
    expect(hasLeftSidebar("/")).toBe(false);
    expect(hasLeftSidebar("/inbox")).toBe(false);
    expect(hasLeftSidebar("/settings")).toBe(false);
  });

  test("returns sentence-case section labels for TopBar breadcrumbs", () => {
    expect(routeSectionLabel("/")).toBe("Beacon");
    expect(routeSectionLabel("/chat")).toBe("Chat");
    expect(routeSectionLabel("/autonomics")).toBe(AUTONOMICS_LABEL);
    expect(routeSectionLabel("/runs")).toBe("Runs");
    expect(routeSectionLabel("/run/123")).toBe("Runs");
    expect(routeSectionLabel("/lab")).toBe("Lab");
    expect(routeSectionLabel("/evals")).toBe("Evals");
    expect(routeSectionLabel("/inbox")).toBe("Inbox");
    expect(routeSectionLabel("/settings")).toBe("Settings");
    expect(routeSectionLabel("/unknown")).toBe("");
  });

  test("persists and toggles expanded state via storage", () => {
    const store = memoryStorage();
    expect(readActivityRailExpanded(store)).toBe(false);

    writeActivityRailExpanded(true, store);
    expect(store.snapshot()[ACTIVITY_RAIL_EXPANDED_KEY]).toBe("1");
    expect(readActivityRailExpanded(store)).toBe(true);

    const next = toggleActivityRailExpanded(true, store);
    expect(next).toBe(false);
    expect(store.snapshot()[ACTIVITY_RAIL_EXPANDED_KEY]).toBe("0");
    expect(readActivityRailExpanded(store)).toBe(false);

    expect(toggleActivityRailExpanded(false, store)).toBe(true);
    expect(readActivityRailExpanded(store)).toBe(true);
  });

  test("tolerates null or throwing storage gracefully", () => {
    expect(readActivityRailExpanded(null)).toBe(false);
    expect(() => writeActivityRailExpanded(true, null)).not.toThrow();

    const broken = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("quota");
      },
    };
    expect(readActivityRailExpanded(broken)).toBe(false);
    expect(() => writeActivityRailExpanded(true, broken)).not.toThrow();
    expect(toggleActivityRailExpanded(false, broken)).toBe(true);
  });
});
