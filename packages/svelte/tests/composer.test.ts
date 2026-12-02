/** Rendered-component pins for the P3 composer blocks (Composer, SlashMenu): SSR render under bun, no DOM. Key rules live in ui-core tests. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createComposer, type SlashCommand, type SlashMenuItem } from "@reactive-agents/ui-core";
import { htmlSnippet, htmlSnippetOf, registerSvelteLoader, renderToHtml } from "./render.js";

registerSvelteLoader();
const { Composer, SlashMenu, DEFAULT_COMPOSER_LABELS } = await import("../src/components/index.js");

describe("Composer footer on a narrow box", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/Composer.svelte"), "utf8");
  test("the footer wraps and the hint clips on one line, so Send cannot be pushed out of view", () => {
    expect(source).toMatch(/\.foot \{[^}]*flex-wrap: wrap/);
    const hint = /\.hint \{([^}]*)\}/.exec(source)?.[1] ?? "";
    expect(hint).toContain("flex: 1 1 0");
    expect(hint).toContain("min-width: 0");
    expect(hint).toContain("overflow: hidden");
    expect(hint).toContain("white-space: nowrap");
  });
  const css = {
    svelte: source,
    react: readFileSync(join(import.meta.dir, "../../react/src/components.css"), "utf8"),
    vue: readFileSync(join(import.meta.dir, "../../vue/src/components/components.css"), "utf8"),
  };
  test.each(Object.entries(css))("%s: below 520px the key hints hide instead of clipping to a lone slash", (_name, text) => {
    expect(text).toMatch(/@media \(max-width: 520px\)[^]*?(\.hint|\.ra-composer-hint) \{[^}]*display: none/);
  });
});

const strip = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const draw = (props: Record<string, unknown>): string => strip(renderToHtml(Composer, props as never));
const drawMenu = (props: Record<string, unknown>): string => strip(renderToHtml(SlashMenu, props as never));

/** The opening tag of the send button. */
const sendTag = (html: string): string => html.match(/<button[^>]*data-ra-send[^>]*>/)?.[0] ?? "";

const COMMANDS: readonly SlashCommand[] = [
  { name: "clear", summary: "Clear the chat", icon: "x" },
  { name: "model", summary: "Switch model", arg: "[model]", picker: "model" },
];
const row = (key: string, extra: Partial<SlashMenuItem> = {}): SlashMenuItem => ({ key, icon: "bolt", label: key, run: () => {}, ...extra });

describe("SlashMenu", () => {
  const base = { items: [row("/clear", { detail: "Clear the chat", hint: "[x]" }), row("/model")], selected: 1, onHover: () => {}, onDismiss: () => {} };
  test("a listbox of options with the selection marked and ids for aria-activedescendant", () => {
    const html = drawMenu({ ...base, id: "m" });
    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-label="Slash commands"');
    expect(html).toContain('id="m-opt-0"');
    expect(html).toContain('id="m-opt-1"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('data-selected="true"');
    expect(html).toContain("data-ra-slash-menu");
    expect(html).toContain("Clear the chat");
    expect(html).toContain("[x]");
  });
  test("string icon ids resolve through the registry; a multi row shows a check box", () => {
    const html = drawMenu({ ...base, items: [row("a", { icon: "mine" }), row("b", { multi: true, active: true })], icons: { mine: '<path d="M0 0"/>' } });
    expect(html).toContain('data-ra-icon="mine"');
    expect(html).toContain('data-ra-icon="check-square"');
    expect(html).toContain('aria-multiselectable="true"');
    expect(html).toContain("Click or Tab toggles");
  });
  test("groups, disabled rows and the back header", () => {
    const html = drawMenu({
      ...base,
      items: [row("a", { group: "Provider" }), row("b", { group: "Provider" }), row("c", { group: "Model", disabled: "No key" })],
      header: { title: "Model", alias: "/model", onBack: () => {} },
    });
    expect(html.match(/class="grp[ "]/g)?.length).toBe(2);
    expect(html).toContain('data-disabled="true"');
    expect(html).toContain('aria-label="Back to all commands"');
    expect(html).toContain("/model");
    expect(html).toContain("Esc to go back");
  });
  test("footer can be reworded or hidden; label and class pass through", () => {
    expect(drawMenu({ ...base, footer: "Pick one" })).toContain("Pick one");
    expect(drawMenu({ ...base, footer: false })).not.toContain("to move");
    const html = drawMenu({ ...base, label: "Commandes", class: "mine", "data-testid": "x" });
    expect(html).toContain('aria-label="Commandes"');
    expect(html).toContain("mine");
    expect(html).toContain('data-testid="x"');
  });
  test("snippets: row replaces the row content, empty shows when there are no rows", () => {
    const custom = drawMenu({ ...base, row: htmlSnippetOf((x: SlashMenuItem) => `<b id="mine">${x.label}</b>`) });
    expect(custom).toContain('id="mine"');
    expect(custom).not.toContain('class="label"');
    const empty = drawMenu({ ...base, items: [], empty: htmlSnippet("<i>No commands</i>") });
    expect(empty).toContain("No commands");
    expect(empty).not.toContain("to move");
  });
});

describe("Composer, controlled", () => {
  test("renders the textarea with its value, hooks and send state", () => {
    const html = draw({ value: "hello" });
    expect(html).toContain("data-ra-composer");
    expect(html).toContain("data-ra-composer-box");
    expect(html).toContain("data-ra-menu-keep");
    expect(html).toContain('aria-label="Message"');
    expect(html).toContain("hello");
    expect(html).toContain('data-action="send"');
    expect(html).toContain('aria-label="Send message"');
    expect(html).toContain("Shift Enter");
  });
  test("the send button is disabled for an empty input and enabled with text", () => {
    expect(sendTag(draw({ value: "" }))).toContain("disabled");
    expect(sendTag(draw({ value: "x" }))).not.toContain("disabled");
  });
  test("while running: empty input offers stop, text offers queue, placeholder says so", () => {
    const stop = draw({ value: "", sending: true });
    expect(stop).toContain('data-action="stop"');
    expect(stop).toContain('aria-label="Stop reply"');
    expect(stop).toContain("Reply in progress");
    expect(stop).toContain("Esc");
    const queue = draw({ value: "next", sending: true });
    expect(queue).toContain('data-action="queue"');
    expect(queue).toContain('aria-label="Queue message"');
  });
  test("sendAction, sendLabel and the busy state override the defaults", () => {
    const html = draw({ value: "x", sendAction: "stop", sendLabel: "Pausing reply", busy: true, busyText: "Stopping…" });
    expect(html).toContain('data-action="stop"');
    expect(html).toContain('aria-label="Pausing reply"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Stopping…");
    expect(sendTag(html)).toContain("disabled");
  });
  test("a queued message shows a strip: waiting while running, Send now once idle", () => {
    const running = draw({ value: "", sending: true, queued: "do the thing\nthen another" });
    expect(running).toContain("data-ra-queued");
    expect(running).toContain("do the thing then another");
    expect(running).toContain("sends when this run ends");
    expect(running).not.toContain("Send now");
    const idle = draw({ value: "", queued: "later" });
    expect(idle).toContain("Send now");
    expect(idle).toContain('aria-label="Clear queued message"');
  });
  test("an open menu wires aria-activedescendant and renders when rows are passed", () => {
    const items = [row("/a"), row("/b")];
    const html = draw({ value: "/", menuOpen: true, menuIndex: 1, menuItems: items, menuId: "cm" });
    expect(html).toContain('aria-controls="cm"');
    expect(html).toContain('aria-activedescendant="cm-opt-1"');
    expect(html).toContain("data-ra-slash-menu");
    const none = draw({ value: "/", menuOpen: true, menuIndex: 0, menuId: "cm" });
    expect(none).toContain('aria-activedescendant="cm-opt-0"');
    expect(none).not.toContain("data-ra-slash-menu");
    expect(draw({ value: "/", menuOpen: false, menuItems: items })).not.toContain("aria-activedescendant");
  });
  test("highlights draw a mirror with marked pieces only when something is marked", () => {
    const marked = draw({ value: "go /skill now", highlights: [{ text: "go ", mark: false }, { text: "/skill", mark: true }, { text: " now", mark: false }] });
    expect(marked).toContain("data-ra-composer-highlights");
    expect(marked).toMatch(/<mark[^>]*>\/skill<\/mark>/);
    const plain = draw({ value: "go", highlights: [{ text: "go", mark: false }] });
    expect(plain).not.toContain("data-ra-composer-highlights");
  });
  test("labels reword any string; class, boxClass and attributes land on the right element", () => {
    const html = draw({ value: "", labels: { placeholder: "Pergunte", send: "Enviar" }, class: "wrapper", boxClass: "inner", "data-mode": "plan" });
    expect(html).toContain("Pergunte");
    expect(html).toContain('aria-label="Enviar"');
    expect(html).toContain("ra-composer-wrap wrapper");
    expect(html).toMatch(/<div[^>]*data-mode="plan"[^>]*class="box inner/);
    expect(DEFAULT_COMPOSER_LABELS.send).toBe("Send message");
  });
  test("snippets render in their slots", () => {
    const html = draw({
      value: "",
      leading: htmlSnippet('<div id="lead"></div>'),
      attachments: htmlSnippet('<div id="att"></div>'),
      banner: htmlSnippet('<div id="ban"></div>'),
      belowField: htmlSnippet('<div id="below"></div>'),
      footerStart: htmlSnippet('<div id="fs"></div>'),
      actions: htmlSnippet('<div id="act"></div>'),
      trailing: htmlSnippet('<div id="trail"></div>'),
    });
    const at = (id: string) => html.indexOf(`id="${id}"`);
    for (const id of ["lead", "att", "ban", "below", "fs", "act", "trail"]) expect(at(id)).toBeGreaterThan(-1);
    expect(at("lead")).toBeLessThan(at("att"));
    expect(at("att")).toBeLessThan(at("ban"));
    expect(at("ban")).toBeLessThan(html.indexOf("<textarea"));
    expect(html.indexOf("<textarea")).toBeLessThan(at("below"));
    expect(at("below")).toBeLessThan(at("fs"));
    expect(at("act")).toBeLessThan(html.indexOf("data-ra-send"));
    expect(html.indexOf("data-ra-send")).toBeLessThan(at("trail"));
  });
});

describe("Composer, drop-in with a controller", () => {
  const make = () => createComposer<SlashCommand>({ commands: COMMANDS, onSend: () => {}, onCommand: () => {} });
  test("renders the controller's text, queue and slash menu", () => {
    const c = make();
    c.setText("/");
    const html = draw({ composer: c });
    expect(html).toContain("data-ra-slash-menu");
    expect(html).toContain("/clear");
    expect(html).toContain("/model");
    expect(html).toContain('aria-activedescendant="');
    expect(html).toMatch(/<kbd[^>]*>\/<\/kbd> commands/);
  });
  test("a controller with a running turn and a queued message shows the strip and stop-or-queue state", () => {
    const c = make();
    c.setSending(true);
    c.setText("next");
    void c.submit();
    const html = draw({ composer: c });
    expect(html).toContain("data-ra-queued");
    expect(html).toContain('data-action="stop"');
  });
  test("plain text shows no menu", () => {
    const c = make();
    c.setText("hello");
    const html = draw({ composer: c });
    expect(html).not.toContain("data-ra-slash-menu");
    expect(html).toContain("hello");
    expect(html).toContain('data-action="send"');
  });
});

describe("styles.css documents and defines the P3 tokens", () => {
  const css = readFileSync(join(import.meta.dir, "../src/components/styles.css"), "utf8");
  const header = css.slice(0, css.indexOf(":root {"));
  const light = css.slice(css.indexOf(":root {"), css.indexOf('\n[data-ra-theme="dark"]'));
  test.each(["--ra-z-menu", "--ra-composer-width", "--ra-radius-panel", "--ra-text-md", "--ra-text-2xs", "--ra-lh-read"])("%s", (token) => {
    expect(light).toContain(`${token}:`);
    expect(header).toContain(token);
  });
  test("the type tokens never go under 11px", () => {
    expect(light).toContain("--ra-text-2xs: 11px");
  });
});
