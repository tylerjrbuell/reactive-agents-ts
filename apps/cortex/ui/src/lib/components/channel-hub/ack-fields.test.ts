/** Server-render pins: the acknowledgement fields show the selected source, its hint and the fields that source needs. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import { ACK_SOURCE_OPTIONS, ackSourceHint, newDraft } from "../../channel-hub.js";

const text = (html: string): string =>
  html.replace(/<!--[^]*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
const render = async (source: "canned" | "narration") =>
  text(await renderComponent(join(import.meta.dir, "AckFields.svelte"), { draft: { ...newDraft("ch-1", "gw-1"), ackOn: true, ackSource: source } }));

describe("AckFields", () => {
  test("narration: recommended label, its hint and the 20s fallback note", async () => {
    const words = await render("narration");
    expect(words).toContain("Narration (recommended)");
    expect(words).toContain("Typing indicator plus the agent's own first line before it uses tools");
    expect(words).toContain('one "Still working on it…" after 20s if nothing was sent');
    expect(words).toContain("Fallback text");
    expect(words).not.toContain("Wait for the model");
  });

  test("canned: the fixed text is the only message", async () => {
    const words = await render("canned");
    expect(words).toContain("Canned text");
    expect(words).toContain("The fixed text below");
    expect(words).not.toContain("Wait for the model");
  });

  test("the select offers two sources, narration first, each with its own hint, and no model-written option", async () => {
    expect(ACK_SOURCE_OPTIONS.map((o) => o.value)).toEqual(["narration", "canned"]);
    expect(new Set(ACK_SOURCE_OPTIONS.map((o) => ackSourceHint(o.value))).size).toBe(2);
    const words = await render("narration");
    expect(words).not.toContain("Model-written");
  });
});
