/** ComposerNotice: SSR render pins (no DOM). The strip is a polite status with an action and a dismiss. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createComposerNotice } from "@reactive-agents/ui-core";
import { registerSvelteLoader, renderToHtml } from "./render.js";

registerSvelteLoader();
const { ComposerNotice } = await import("../src/components/index.js");

const strip = (html: string): string => html.replace(/<!--[^]*?-->/g, "");

describe("ComposerNotice", () => {
  test("renders nothing while no notice is on show", () => {
    const html = strip(renderToHtml(ComposerNotice, { notice: createComposerNotice() } as never));
    expect(html).not.toContain("data-ra-composer-notice");
  });
  test("shows the message as a polite status with its action and a dismiss button", () => {
    const notice = createComposerNotice();
    notice.show({ message: "Draft replaced", action: { label: "Restore", onClick: () => {} } });
    const html = strip(renderToHtml(ComposerNotice, { notice, dismissLabel: "Close" } as never));
    expect(html).toContain("data-ra-composer-notice");
    expect(html).toContain('role="status"');
    expect(html).toContain("Draft replaced");
    expect(html).toContain("Restore");
    expect(html).toContain('aria-label="Close"');
  });
  test("a notice with no action has no action button", () => {
    const notice = createComposerNotice();
    notice.show({ message: "Prompt saved" });
    const html = strip(renderToHtml(ComposerNotice, { notice } as never));
    expect(html).toContain("Prompt saved");
    expect(html).not.toContain("data-ra-notice-action");
  });
  test("honours reduced motion", () => {
    const src = readFileSync(join(import.meta.dir, "../src/components/ComposerNotice.svelte"), "utf8");
    expect(src).toMatch(/prefers-reduced-motion: reduce/);
  });
});
