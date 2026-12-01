import { describe, expect, it } from "bun:test";
import { deskInterruptToast, pauseToast } from "./run-controls.js";

describe("Cortex Pause / Stop wording (rules are pinned in ui-core run-controls.test.ts)", () => {
  it("points a chat at /durable and a desk run at the Lab", () => {
    expect(pauseToast({ ok: true, persisted: false }).detail).toContain("with /durable");
    expect(pauseToast({ ok: true, persisted: false }).detail).not.toContain("Lab");
    expect(deskInterruptToast("stop", { ok: true, persisted: false }).detail).toContain("Lab · Execution");
  });

  it("the chat toast points at the reply", () => {
    expect(pauseToast({ ok: true, persisted: true }).detail).toContain("under the reply");
  });

  it("the desk toast points at the Runs page", () => {
    expect(deskInterruptToast("stop", { ok: true, persisted: true }).detail).toContain("Runs page");
  });
});
