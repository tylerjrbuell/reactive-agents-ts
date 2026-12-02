/**
 * Composer feedback goes to the composer notice, never the global toast stack (where it could sit
 * over Send). The notice's own rules are pinned in `packages/ui-core/tests/composer-notice.test.ts`;
 * these pins are the wiring: the three raisers use it and the composer renders it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { composerNotice } from "./chat-composer-notice.js";

const read = (rel: string): string => readFileSync(join(import.meta.dir, "..", rel), "utf8");

describe("composer notice wiring", () => {
  test("Draft replaced, config applied and Prompt saved raise a composer notice, not a toast", () => {
    const panel = read("components/ChatPanel.svelte");
    expect(panel).toContain('message: "Draft replaced.');
    expect(panel).not.toMatch(/toast\.prompt\(\{\s*kind: "info",\s*title: "Draft replaced"/);
    expect(panel).toMatch(/composerNotice\.show\(\{ message: configAppliedNote/);
    expect(read("components/chat/ChatSavePromptButton.svelte")).toMatch(/composerNotice\.show\(\{ message: input\.snapshot \? "Prompt saved/);
  });
  test("the chat composer renders the notice from the same store", () => {
    const composer = read("components/chat/ChatComposer.svelte");
    expect(composer).toContain("<ComposerNotice notice={composerNotice}");
  });
  test("the store is one shared notice that holds a single message", () => {
    composerNotice.show({ message: "a" });
    composerNotice.show({ message: "b" });
    expect(composerNotice.get()?.message).toBe("b");
    composerNotice.dismiss();
    expect(composerNotice.get()).toBeNull();
  });
});
