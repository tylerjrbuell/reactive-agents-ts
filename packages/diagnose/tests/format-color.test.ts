import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { green } from "../src/lib/format.js";

describe("format color gating", () => {
  let originalNoColor: string | undefined;
  let originalIsTTY: boolean | undefined;

  beforeEach(() => {
    originalNoColor = process.env.NO_COLOR;
    originalIsTTY = process.stdout.isTTY;
  });

  afterEach(() => {
    if (originalNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = originalNoColor;
    process.stdout.isTTY = originalIsTTY as boolean;
  });

  it("emits plain text when NO_COLOR is set, even on a TTY", () => {
    process.stdout.isTTY = true;
    process.env.NO_COLOR = "1";
    expect(green("x")).toBe("x");
  });

  it("emits ANSI on a TTY when NO_COLOR is unset", () => {
    process.stdout.isTTY = true;
    delete process.env.NO_COLOR;
    expect(green("x")).toContain("\x1b[32m");
  });

  it("treats an empty NO_COLOR as unset", () => {
    process.stdout.isTTY = true;
    process.env.NO_COLOR = "";
    expect(green("x")).toContain("\x1b[32m");
  });

  it("emits plain text when stdout is not a TTY", () => {
    process.stdout.isTTY = false;
    delete process.env.NO_COLOR;
    expect(green("x")).toBe("x");
  });
});
