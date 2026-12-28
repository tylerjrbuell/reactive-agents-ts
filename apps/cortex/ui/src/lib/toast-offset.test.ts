/** Toast placement by route: bottom-left inside the docked sidebar on chat/autonomics (0 overlap with bottom-right assistant receipt, action buttons, composer, header, or Inspector at 1280x720 & 1440x900); bottom-right on all other routes. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BEACON_TOAST_BOTTOM_PX,
  CHAT_HEADER_FALLBACK_TOP_PX,
  CHAT_HEADER_TOAST_GAP_PX,
  CHAT_SIDEBAR_TOAST_LEFT_PX,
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
    "%s: bottom-left so multi-approval toasts never cover bottom-right assistant receipt/actions, header, or Inspector",
    (path) => {
      expect(toastPlacementFor(path)).toEqual({
        side: "left",
        vertical: "bottom",
        top: HEADER_TOAST_TOP_PX,
        bottom: CHAT_TOAST_BOTTOM_PX,
      });
    },
  );
  test("other routes dock bottom-right with standard corner offset", () => {
    expect(toastPlacementFor("/runs", 150).side).toBe("right");
    expect(toastPlacementFor("/runs", 150).vertical).toBe("bottom");
    expect(toastPlacementFor("/runs", 150).bottom).toBe(TOAST_BOTTOM_PX);
  });
  test("Beacon: bottom-right above prompt bar", () => {
    expect(toastPlacementFor("/")).toEqual({
      side: "right",
      vertical: "bottom",
      top: HEADER_TOAST_TOP_PX,
      bottom: BEACON_TOAST_BOTTOM_PX,
    });
  });
  test.each(["/lab", "/runs", "/settings", "/chatty"])("%s: bottom-right standard offset", (path) => {
    expect(toastPlacementFor(path).side).toBe("right");
    expect(toastPlacementFor(path).vertical).toBe("bottom");
    expect(toastPlacementFor(path).bottom).toBe(TOAST_BOTTOM_PX);
  });
});

describe("ToastContainer wiring", () => {
  test("passes side, vertical, top, and sidebar class wiring to Toaster", () => {
    const src = readFileSync(join(import.meta.dir, "components/ToastContainer.svelte"), "utf8");
    expect(src).toContain("{side}");
    expect(src).toContain("vertical={placement.vertical}");
    expect(src).toContain("top={placement.top}");
    expect(src).toContain("cx-toast-sidebar");
    expect(src).toContain("--cx-toast-left");
    expect(src).toContain("--cx-toast-max-width");
  });
});

describe("chatToastAnchor", () => {
  test("1280x720 with docked left sidebar and open Inspector: toast stays strictly inside left sidebar footprint (0 overlap with chat receipt/actions/composer/Inspector)", () => {
    const sidebarRight = 304; // 48px ActivityRail + 256px ChatSessionList
    const a = chatToastAnchor("/chat", {
      viewportWidth: 1280,
      viewportHeight: 720,
      composerTop: 610,
      inspectorLeft: 832,
      sidebarRight,
    });
    expect(a.side).toBe("left");
    expect(a.bottom).toBe(CHAT_TOAST_BOTTOM_PX);
    expect(a.right).toBeNull();
    expect(a.left).toBe(CHAT_SIDEBAR_TOAST_LEFT_PX);
    expect(a.maxWidth).not.toBeNull();
    // Toast right edge stays strictly left of the chat column (x >= sidebarRight).
    expect((a.left ?? 0) + (a.maxWidth ?? 0)).toBeLessThanOrEqual(sidebarRight);
  });

  test("1440x900 with docked left sidebar (Inspector open or closed): toast stays strictly inside left sidebar footprint", () => {
    const sidebarRight = 304;
    for (const inspectorLeft of [null, 992]) {
      const a = chatToastAnchor("/chat", {
        viewportWidth: 1440,
        viewportHeight: 900,
        composerTop: 790,
        inspectorLeft,
        sidebarRight,
      });
      expect(a.side).toBe("left");
      expect(a.bottom).toBe(CHAT_TOAST_BOTTOM_PX);
      expect(a.left).toBe(CHAT_SIDEBAR_TOAST_LEFT_PX);
      expect((a.left ?? 0) + (a.maxWidth ?? 0)).toBeLessThanOrEqual(sidebarRight);
    }
  });

  test("narrow desktop without docked sidebar (1024, sidebar hidden): bottom-left lifted above the composer", () => {
    const a = chatToastAnchor("/chat", {
      viewportWidth: 1024,
      viewportHeight: 768,
      composerTop: 626,
      inspectorLeft: null,
      sidebarRight: null,
    });
    expect(a.side).toBe("left");
    expect(a.bottom).toBe(768 - 626 + TOAST_CLEARANCE_PX);
    expect(a.right).toBeNull();
    expect(a.left).toBeNull();
  });

  test("not measured yet: bottom-left route default", () => {
    const a = chatToastAnchor("/chat", {
      viewportWidth: 1440,
      viewportHeight: 900,
      composerTop: null,
      inspectorLeft: null,
      sidebarRight: null,
    });
    expect(a).toEqual({
      side: "left",
      bottom: CHAT_TOAST_BOTTOM_PX,
      right: null,
      left: null,
      maxWidth: null,
    });
  });

  test("narrow screens keep the Toaster's full-width rule", () => {
    const a = chatToastAnchor("/chat", {
      viewportWidth: 600,
      viewportHeight: 800,
      composerTop: 700,
      inspectorLeft: 300,
      sidebarRight: 0,
    });
    expect(a).toEqual({
      side: "left",
      bottom: CHAT_TOAST_BOTTOM_PX,
      right: null,
      left: null,
      maxWidth: null,
    });
  });
});
