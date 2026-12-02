import { describe, expect, test } from "bun:test";
import { composerKeyAction, composerKeyHandled } from "../src/composer/composer-keys.js";
import { clampMenuIndex, keepsMenuOpen, menuFooterHint, menuRowIcon, moveMenuIndex, startsGroup } from "../src/composer/slash-menu.js";

const idle = { menuOpen: false, hasQueued: false };
const open = { menuOpen: true, hasQueued: false };

describe("composerKeyAction", () => {
  test("an IME composition owns Enter and Tab", () => {
    expect(composerKeyAction({ key: "Enter", isComposing: true }, open)).toEqual({ kind: "ignore" });
    expect(composerKeyAction({ key: "Enter", keyCode: 229 }, idle)).toEqual({ kind: "ignore" });
    expect(composerKeyHandled({ kind: "ignore" })).toBe(false);
  });
  test("Enter submits, Shift+Enter is a newline", () => {
    expect(composerKeyAction({ key: "Enter" }, idle)).toEqual({ kind: "submit" });
    expect(composerKeyAction({ key: "Enter", shiftKey: true }, idle)).toEqual({ kind: "none" });
    expect(composerKeyHandled({ kind: "none" })).toBe(false);
    expect(composerKeyHandled({ kind: "submit" })).toBe(true);
  });
  test("with a menu open: arrows move, Tab and Enter pick, Escape closes", () => {
    expect(composerKeyAction({ key: "ArrowDown" }, open)).toEqual({ kind: "menu-move", delta: 1 });
    expect(composerKeyAction({ key: "ArrowUp" }, open)).toEqual({ kind: "menu-move", delta: -1 });
    expect(composerKeyAction({ key: "Tab" }, open)).toEqual({ kind: "menu-pick", via: "tab" });
    expect(composerKeyAction({ key: "Enter" }, open)).toEqual({ kind: "menu-pick", via: "enter" });
    expect(composerKeyAction({ key: "Escape" }, open)).toEqual({ kind: "menu-close" });
  });
  test("Shift+Enter with a menu open is still a newline, and arrows do nothing without a menu", () => {
    expect(composerKeyAction({ key: "Enter", shiftKey: true }, open)).toEqual({ kind: "none" });
    expect(composerKeyAction({ key: "ArrowDown" }, idle)).toEqual({ kind: "none" });
    expect(composerKeyAction({ key: "Tab" }, idle)).toEqual({ kind: "none" });
  });
  test("enterSends lets Enter send through an open menu; Tab still picks", () => {
    expect(composerKeyAction({ key: "Enter" }, { ...open, enterSends: true })).toEqual({ kind: "submit" });
    expect(composerKeyAction({ key: "Tab" }, { ...open, enterSends: true })).toEqual({ kind: "menu-pick", via: "tab" });
  });
  test("Escape clears a queued message only when no menu is open", () => {
    expect(composerKeyAction({ key: "Escape" }, { menuOpen: false, hasQueued: true })).toEqual({ kind: "clear-queued" });
    expect(composerKeyAction({ key: "Escape" }, { menuOpen: true, hasQueued: true })).toEqual({ kind: "menu-close" });
    expect(composerKeyAction({ key: "Escape" }, idle)).toEqual({ kind: "none" });
  });
});

describe("menu helpers", () => {
  test("moveMenuIndex wraps both ways and survives an empty list", () => {
    expect(moveMenuIndex(0, 3, 1)).toBe(1);
    expect(moveMenuIndex(2, 3, 1)).toBe(0);
    expect(moveMenuIndex(0, 3, -1)).toBe(2);
    expect(moveMenuIndex(0, 0, 1)).toBe(0);
  });
  test("clampMenuIndex keeps the highlight in the list", () => {
    expect(clampMenuIndex(5, 3)).toBe(2);
    expect(clampMenuIndex(-1, 3)).toBe(0);
    expect(clampMenuIndex(4, 0)).toBe(0);
  });
  test("keepsMenuOpen: multi rows stay open on click and Tab, never on Enter", () => {
    expect(keepsMenuOpen({ multi: true }, "click")).toBe(true);
    expect(keepsMenuOpen({ multi: true }, "tab")).toBe(true);
    expect(keepsMenuOpen({ multi: true }, "enter")).toBe(false);
    expect(keepsMenuOpen({}, "click")).toBe(false);
  });
  test("startsGroup marks the first row of each run of a group", () => {
    const rows = [{ group: "A" }, { group: "A" }, { group: "B" }, {}];
    expect(rows.map((_, i) => startsGroup(rows, i))).toEqual([true, false, true, false]);
  });
  test("menuRowIcon: check box for multi, check mark for active, else its own", () => {
    expect(menuRowIcon({ icon: "bolt", multi: true, active: true })).toBe("check-square");
    expect(menuRowIcon({ icon: "bolt", multi: true })).toBe("square");
    expect(menuRowIcon({ icon: "bolt", active: true })).toBe("check-circle");
    expect(menuRowIcon({ icon: "bolt" })).toBe("bolt");
  });
  test("the footer hint depends on the menu kind", () => {
    expect(menuFooterHint({ multi: true, inPanel: true })).toContain("toggles");
    expect(menuFooterHint({ multi: false, inPanel: true })).toContain("Esc to go back");
    expect(menuFooterHint({ multi: false, inPanel: false })).toContain("Tab to complete");
  });
});
