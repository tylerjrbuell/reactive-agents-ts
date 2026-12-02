import { describe, expect, test } from "bun:test";
import { createComposer } from "../src/composer/create-composer.js";
import type { SlashCommand } from "../src/composer/slash-commands.js";

const COMMANDS: readonly SlashCommand[] = [
  { name: "clear", summary: "Clear the chat" },
  { name: "model", summary: "Switch model", arg: "[model]", picker: "model" },
  { name: "rename", summary: "Rename", arg: "<name>" },
  { name: "strategy", summary: "Strategy", arg: "[name]", picker: "strategy" },
];

function make(extra: Partial<Parameters<typeof createComposer<SlashCommand>>[0]> = {}) {
  const sent: string[] = [];
  const commands: string[] = [];
  let stops = 0;
  const c = createComposer<SlashCommand>({
    commands: COMMANDS,
    onSend: (t) => void sent.push(t),
    onCommand: (cmd, arg) => void commands.push(`${cmd.name}:${arg}`),
    onStop: () => void (stops += 1),
    runsDuringRun: (cmd) => cmd.name === "model",
    ...extra,
  });
  return { c, sent, commands, stops: () => stops };
}
const key = (key: string, shiftKey = false) => ({ key, shiftKey });

describe("sending", () => {
  test("Enter sends the trimmed text and clears the input", async () => {
    const { c, sent } = make();
    c.setText("  hello  ");
    await c.submit();
    expect(sent).toEqual(["hello"]);
    expect(c.getState().text).toBe("");
  });
  test("blank input sends nothing", async () => {
    const { c, sent } = make();
    c.setText("   ");
    await c.submit();
    expect(sent).toEqual([]);
  });
  test("an exact command goes to onCommand with its argument", async () => {
    const { c, sent, commands } = make();
    c.setText("/rename my chat");
    await c.submit();
    expect(commands).toEqual(["rename:my chat"]);
    expect(sent).toEqual([]);
    expect(c.getState().text).toBe("");
  });
  test("an unknown /word is sent as a message by default, or reported when asked", async () => {
    const a = make();
    a.c.setText("/nope x");
    await a.c.submit();
    expect(a.sent).toEqual(["/nope x"]);
    const seen: string[] = [];
    const b = make({ onUnknownCommand: (p) => void seen.push(p.query) });
    b.c.setText("/nope x");
    await b.c.submit();
    expect(seen).toEqual(["nope"]);
    expect(b.sent).toEqual([]);
  });
});

describe("queue during a run", () => {
  test("a message typed during a run is queued, a second is appended", async () => {
    const { c, sent } = make();
    c.setSending(true);
    c.setText("first");
    await c.submit();
    c.setText("second");
    await c.submit();
    expect(sent).toEqual([]);
    expect(c.getState().queued).toBe("first\nsecond");
    expect(c.getState().text).toBe("");
  });
  test("the queued message goes out when the run ends normally, and stays after a stop", async () => {
    const a = make();
    a.c.setSending(true);
    a.c.setText("later");
    await a.c.submit();
    a.c.setSending(false);
    expect(a.sent).toEqual(["later"]);
    expect(a.c.getState().queued).toBeNull();

    const b = make();
    b.c.setSending(true);
    b.c.setText("later");
    await b.c.submit();
    b.c.stop();
    b.c.setSending(false);
    expect(b.sent).toEqual([]);
    expect(b.c.getState().queued).toBe("later");
    b.c.sendQueuedNow();
    expect(b.sent).toEqual(["later"]);
  });
  test("a failed run keeps the message queued", async () => {
    const { c, sent } = make();
    c.setSending(true);
    c.setText("later");
    await c.submit();
    c.setSending(false, true);
    expect(sent).toEqual([]);
    expect(c.getState().queued).toBe("later");
  });
  test("a command that runs during a run is not queued", async () => {
    const { c, commands } = make();
    c.setSending(true);
    c.setText("/model gpt");
    await c.submit();
    expect(commands).toEqual(["model:gpt"]);
    expect(c.getState().queued).toBeNull();
  });
  test("the send button: send, queue, or stop on an empty input", () => {
    const { c } = make();
    expect(c.sendAction()).toBe("send");
    c.setSending(true);
    expect(c.sendAction()).toBe("stop");
    c.setText("x");
    expect(c.sendAction()).toBe("queue");
    c.setText("/model ");
    expect(c.sendAction()).toBe("send");
  });
  test("stop calls onStop", () => {
    const { c, stops } = make();
    c.stop();
    expect(stops()).toBe(1);
  });
});

describe("menu and keys", () => {
  test("typing / lists every command; typing a word ranks them", () => {
    const { c } = make();
    c.setText("/");
    expect(c.menu().open).toBe(true);
    expect(c.menu().items.map((i) => i.label)).toEqual(["/clear", "/model", "/rename", "/strategy"]);
    c.setText("/st");
    expect(c.menu().items.map((i) => i.label)).toEqual(["/strategy"]);
  });
  test("no menu for ordinary text, and none once an argument is typed without a picker builder", () => {
    const { c } = make();
    c.setText("hello");
    expect(c.menu().open).toBe(false);
    c.setText("/model gp");
    expect(c.menu().open).toBe(false);
  });
  test("arrows move the highlight and wrap; the highlight resets when the word changes", () => {
    const { c } = make();
    c.setText("/");
    expect(c.keydown(key("ArrowDown")).handled).toBe(true);
    expect(c.menu().index).toBe(1);
    c.keydown(key("ArrowUp"));
    c.keydown(key("ArrowUp"));
    expect(c.menu().index).toBe(3);
    c.setText("/s");
    expect(c.menu().index).toBe(0);
  });
  test("Tab completes a command that waits for an argument; Enter runs one that does not", async () => {
    const { c, commands } = make();
    c.setText("/mo");
    c.keydown(key("Tab"));
    expect(c.getState().text).toBe("/model ");
    c.setText("/cl");
    c.keydown(key("Enter"));
    expect(commands).toEqual(["clear:"]);
    expect(c.getState().text).toBe("");
  });
  test("Enter on a command that waits for an argument completes it instead of running it", () => {
    const { c, commands } = make();
    c.setText("/ren");
    c.keydown(key("Enter"));
    expect(c.getState().text).toBe("/rename ");
    expect(commands).toEqual([]);
  });
  test("Escape dismisses the menu until the user types again", () => {
    const { c } = make();
    c.setText("/");
    c.keydown(key("Escape"));
    expect(c.menu().open).toBe(false);
    c.setText("/c");
    expect(c.menu().open).toBe(true);
  });
  test("Escape with no menu clears a queued message", async () => {
    const { c } = make();
    c.setSending(true);
    c.setText("q");
    await c.submit();
    expect(c.keydown(key("Escape")).handled).toBe(true);
    expect(c.getState().queued).toBeNull();
  });
  test("Enter in plain text submits; Shift+Enter and IME do not", async () => {
    const { c, sent } = make();
    c.setText("hi");
    expect(c.keydown({ key: "Enter", isComposing: true }).handled).toBe(false);
    expect(c.keydown(key("Enter", true)).handled).toBe(false);
    expect(sent).toEqual([]);
    c.keydown(key("Enter"));
    await Promise.resolve();
    expect(sent).toEqual(["hi"]);
  });
  test("during a run the list opens but a command panel only for live commands", () => {
    const { c } = make({ menuItems: (ctx) => (ctx.slash.hasArg ? [{ key: "a", icon: "bolt", label: "a", run: () => {} }] : []) });
    c.setSending(true);
    c.setText("/strategy x");
    expect(c.menu().open).toBe(false);
    c.setText("/model x");
    expect(c.menu().open).toBe(true);
  });
  test("a custom menuItems builder supplies second-level rows; a multi row keeps the menu open, Enter closes it", () => {
    let toggled = 0;
    const { c } = make({
      menuItems: (ctx) => (ctx.slash.hasArg ? [{ key: "m", icon: "bolt", label: "m", multi: true, run: () => void (toggled += 1) }] : []),
    });
    c.setText("/model ");
    c.choose(0);
    expect(toggled).toBe(1);
    expect(c.menu().open).toBe(true);
    c.keydown(key("Enter"));
    expect(toggled).toBe(2);
    expect(c.menu().open).toBe(false);
  });
});

describe("subscribe", () => {
  test("runs now and on every change, and stops after unsubscribe", () => {
    const { c } = make();
    const seen: string[] = [];
    const off = c.subscribe((s) => void seen.push(s.text));
    c.setText("a");
    off();
    c.setText("b");
    expect(seen).toEqual(["", "a"]);
  });
});
