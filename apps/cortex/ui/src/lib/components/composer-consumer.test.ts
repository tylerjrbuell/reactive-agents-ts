/**
 * Consumer pin: Cortex's chat composer and slash menu are the `Composer` and `SlashMenu` blocks of
 * `@reactive-agents/svelte/components` (read from the package's built `dist`), its command list is
 * data bound to the framework's slash registry, and its generic rules are ui-core's. The blocks'
 * own cases live in `packages/svelte/tests/composer.test.ts` and `packages/ui-core/tests/`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "svelte/server";
import { composerKeyAction, createSlashRegistry } from "@reactive-agents/ui-core";
import { CHAT_COMMANDS, CHAT_REGISTRY, matchCommands, parseSlash, resolveCommand } from "../chat-commands.js";
import { ICON_PATHS } from "../icons.js";
import { registerSvelteLoader } from "./kit/test-render.js";

registerSvelteLoader();
const { SlashMenu, Composer } = await import("@reactive-agents/svelte/components");

const read = (p: string) => readFileSync(join(import.meta.dir, "..", p), "utf8");

describe("Cortex's command list runs on the framework's registry", () => {
  test("the registry is the list, and the helpers are bound to it", () => {
    expect(CHAT_REGISTRY.commands).toBe(CHAT_COMMANDS);
    expect(matchCommands("go").map((c) => c.name).slice(0, 2)).toEqual(["go", "goal"]);
    expect(resolveCommand(parseSlash("/export json")!)?.name).toBe("export");
    expect(createSlashRegistry(CHAT_COMMANDS).find("btw")?.arg).toBe("<question>");
  });
  test("every command icon is in the Cortex icon set the menu renders through", () => {
    for (const c of CHAT_COMMANDS) expect(Object.keys(ICON_PATHS)).toContain(c.icon);
  });
});

describe("the menu and composer render Cortex's icons through its registry", () => {
  test("SlashMenu draws a Cortex-only icon id", () => {
    const html = render(SlashMenu, {
      props: {
        items: [{ key: "a", icon: "compress", label: "/compact", run: () => {} }],
        selected: 0,
        onHover: () => {},
        onDismiss: () => {},
        icons: ICON_PATHS,
      },
    }).body;
    expect(html).toContain('data-ra-icon="compress"');
  });
  test("Composer draws the send icon and takes its layout hooks", () => {
    const html = render(Composer, { props: { value: "hi", icons: ICON_PATHS } }).body;
    expect(html).toContain("data-ra-composer-box");
    expect(html).toContain('data-ra-icon="send"');
  });
  test("Enter and Escape rules are the framework's", () => {
    expect(composerKeyAction({ key: "Enter" }, { menuOpen: false, hasQueued: false })).toEqual({ kind: "submit" });
    expect(composerKeyAction({ key: "Escape" }, { menuOpen: false, hasQueued: true })).toEqual({ kind: "clear-queued" });
  });
});

describe("Cortex holds no copy of the generic composer logic", () => {
  test("the adapters import the package blocks", () => {
    expect(read("components/ChatSlashMenu.svelte")).toContain('from "@reactive-agents/svelte/components"');
    expect(read("components/chat/ChatComposer.svelte")).toContain('from "@reactive-agents/svelte/components"');
  });
  test("the generic parse, rank and queue rules are not defined in Cortex", () => {
    const commands = read("chat-commands.ts");
    expect(commands).not.toContain("export function parseSlash");
    expect(commands).not.toContain("startsWith(query)");
    const panel = read("components/ChatPanel.svelte");
    expect(panel).not.toContain("e.isComposing");
    expect(panel).not.toContain("keyCode === 229");
  });
});

describe("the composer notice sits inside the composer card", () => {
  const src = read("components/chat/ChatComposer.svelte");
  test("it renders in the card's leading slot, in flow, never absolutely over the page", () => {
    expect(src).toContain("leading={leadingRow}");
    expect(src).toMatch(/snippet leadingRow\(\)[\s\S]*<ComposerNotice[\s\S]*quickBar/);
    expect(src).not.toMatch(/position:\s*absolute;[^}]*bottom:\s*calc\(100%/);
    expect(src).not.toMatch(/\.composer-notice\s*\{[^}]*position:\s*absolute/);
    expect(src).not.toMatch(/<div class="composer-slot">\s*(<!--[\s\S]*?-->\s*)?<div class="composer-notice"/);
  });
});
