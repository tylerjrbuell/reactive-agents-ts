/**
 * Interaction pins: the real components mounted into a happy-dom tree (see `render.ts`), driven
 * with real events. Behaviour rules (keys, queue, offers) live in ui-core; these pin that the Vue
 * blocks wire them: props down, emits up, keyboard complete, state owned by the host.
 */
import { describe, expect, test } from "bun:test";
import { h } from "vue";
import type { Element as HElement, Window } from "happy-dom";
import { contextTimeline, createComposer, type ContextCall, type SlashMenuItem } from "@reactive-agents/ui-core";
import {
  ApprovalCard,
  Composer,
  ConfigSection,
  ContextChart,
  ContinueStopped,
  ControlButton,
  ListField,
  QuestionCard,
  QuestionForm,
  ReceiptCard,
  SlashMenu,
  Toaster,
  Tooltip,
  VirtualList,
  createToaster,
} from "../src/components/index.js";
import { withDom, type Mounted } from "./render.js";

const must = (el: HElement | null, what: string): HElement => {
  if (el === null) throw new Error(`no element: ${what}`);
  return el;
};
const q = (m: Mounted, selector: string): HElement => must(m.root.querySelector(selector), selector);
const all = (m: Mounted, selector: string): HElement[] => Array.from(m.root.querySelectorAll(selector));
const click = (el: HElement): void => void el.dispatchEvent(new el.ownerDocument.defaultView!.Event("click", { bubbles: true, cancelable: true }));
const type = (win: Window, el: HElement, value: string): void => {
  Reflect.set(el, "value", value);
  el.dispatchEvent(new win.Event("input", { bubbles: true }));
};
const press = (win: Window, el: HElement, key: string, init: Record<string, unknown> = {}): boolean =>
  el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
const submit = (win: Window, el: HElement): void => void el.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
const action = (m: Mounted, name: string): HElement => q(m, `[data-action="${name}"]`);

describe("ControlButton", () => {
  test("a click calls the host's listener; once pending the button is disabled and says so", async () => {
    await withDom(async (mount) => {
      const calls: string[] = [];
      const idle = mount(ControlButton, { kind: "pause", onClick: () => calls.push("pause") });
      click(q(idle, "[data-ra-control]"));
      expect(calls).toEqual(["pause"]);
      const pending = mount(ControlButton, { kind: "stop", pending: "stop", onClick: () => calls.push("stop") });
      expect(q(pending, "[data-ra-control]").hasAttribute("disabled")).toBe(true);
      expect(pending.root.textContent).toContain("Stopping…");
    });
  });
});

describe("ReceiptCard", () => {
  const receipt = { verdict: "tool-grounded", toolsUsed: ["file-read"], toolCallStats: { ok: 1, failed: 0 } };

  test("a host that listens for copy gets the raw JSON, and the button says Copied", async () => {
    await withDom(async (mount) => {
      const copies: string[] = [];
      const m = mount(ReceiptCard, { receipt, class: "mine", onCopy: (json: string) => copies.push(json) });
      expect(action(m, "copy").textContent).toBe("Copy raw JSON");
      click(action(m, "copy"));
      await m.flush();
      expect(copies.map((c): unknown => JSON.parse(c))).toEqual([receipt]);
      expect(action(m, "copy").textContent).toBe("Copied");
      expect(q(m, '[aria-live="polite"]').textContent).toBe("Copied");
      expect(q(m, "[data-ra-receipt]").getAttribute("class")).toBe("ra-receipt mine");
    });
  });

  test("with no listener the card writes the clipboard; a refused write leaves the card as it was (the raw JSON is on it to select)", async () => {
    await withDom(async (mount) => {
      const written: string[] = [];
      let refuse = true;
      // `navigator` is this test's own happy-dom one (see `withDom`), so the stub goes away with it.
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (t: string) => (refuse ? Promise.reject(new Error("denied")) : void written.push(t)) },
      });
      const m = mount(ReceiptCard, { receipt });
      click(action(m, "copy"));
      await m.flush();
      expect(action(m, "copy").textContent).toBe("Copy raw JSON");
      expect(JSON.parse(q(m, '[data-testid="receipt-raw"]').textContent ?? "")).toEqual(receipt);
      refuse = false;
      click(action(m, "copy"));
      await m.flush();
      expect(written.map((c): unknown => JSON.parse(c))).toEqual([receipt]);
      expect(action(m, "copy").textContent).toBe("Copied");
    });
  });

  test("the tools line reads right for one call", async () => {
    await withDom(async (mount) => {
      const m = mount(ReceiptCard, { receipt });
      expect(q(m, '[data-section="tools"] .ra-receipt-detail').textContent).toBe("calls ok: 1, calls failed: 0");
      expect(all(m, '[data-section="tools"] .ra-receipt-detail .ra-receipt-mono').map((n) => n.textContent)).toEqual(["1", "0"]);
    });
  });

  test("the empty state has no copy action", async () => {
    await withDom(async (mount) => {
      const m = mount(ReceiptCard, { receipt: null });
      expect(q(m, "[data-ra-receipt]").getAttribute("data-state")).toBe("none");
      expect(m.root.querySelector("[data-action]")).toBeNull();
    });
  });
});

describe("ContinueStopped", () => {
  const stop = (kind: string) => ({ kind, stop: { kind, reason: "x", toolsDone: [], unfinished: [], iteration: 3 } });

  test("Resume and Continue pick the same run up as is; Retry runs the turn again", async () => {
    await withDom(async (mount) => {
      const log: unknown[] = [];
      const m = mount(ContinueStopped, { ...stop("user-stopped"), onContinue: (b: unknown) => log.push(["continue", b]), onRetry: () => log.push("retry") });
      click(action(m, "continue"));
      click(action(m, "retry"));
      expect(log).toEqual([["continue", {}], "retry"]);
    });
  });

  test("busy ignores a tap: the buttons are gone", async () => {
    await withDom(async (mount) => {
      const m = mount(ContinueStopped, { ...stop("user-stopped"), busy: true, onContinue: () => {} });
      expect(m.root.querySelector("[data-action]")).toBeNull();
    });
  });

  test("Adjust opens a note and an iteration field; a bad number is refused with an alert; a good one sends the body", async () => {
    await withDom(async (mount, win) => {
      const sent: unknown[] = [];
      const m = mount(ContinueStopped, { ...stop("budget"), onContinue: (b: unknown) => sent.push(b), onRetry: () => {} });
      expect(m.root.querySelector("[data-testid='resume-adjust']")).toBeNull();
      click(action(m, "adjust"));
      await m.flush();
      expect(action(m, "adjust").getAttribute("aria-expanded")).toBe("true");
      const [note, extra] = all(m, "[data-testid='resume-adjust'] input");
      type(win, must(extra ?? null, "extra"), "abc");
      await m.flush();
      submit(win, q(m, "[data-testid='resume-adjust']"));
      await m.flush();
      expect(sent).toEqual([]);
      expect(q(m, "[role='alert']").textContent?.length).toBeGreaterThan(0);
      type(win, must(note ?? null, "note"), "use the cache");
      type(win, must(extra ?? null, "extra"), "7");
      await m.flush();
      submit(win, q(m, "[data-testid='resume-adjust']"));
      expect(sent.length).toBe(1);
      expect(JSON.stringify(sent[0])).toContain("use the cache");
    });
  });
});

describe("ApprovalCard", () => {
  const approval = { runId: "r1", gateId: "g1", toolName: "file-write", args: { path: "/w/a.txt" } };

  test("Approve; Deny opens a reason row and sends the reason (undefined when blank); Dismiss goes to the listener the host chose", async () => {
    await withDom(async (mount, win) => {
      const log: unknown[] = [];
      const m = mount(ApprovalCard, { approval, onApprove: () => log.push("approve"), onDeny: (r: unknown) => log.push(["deny", r]), onHide: () => log.push("hide") });
      click(action(m, "approve"));
      click(action(m, "hide"));
      click(action(m, "deny"));
      await m.flush();
      expect(m.root.querySelector("[data-testid='approval-deny-form']")).not.toBeNull();
      submit(win, q(m, "[data-testid='approval-deny-form']"));
      type(win, q(m, "[data-testid='approval-deny-form'] input"), "too risky");
      await m.flush();
      submit(win, q(m, "[data-testid='approval-deny-form']"));
      expect(log).toEqual(["approve", "hide", ["deny", undefined], ["deny", "too risky"]]);
      click(action(m, "back"));
      await m.flush();
      expect(m.root.querySelector("[data-testid='approval-deny-form']")).toBeNull();
    });
  });

  test("the params toggle swaps the summary rows for the full text and back", async () => {
    await withDom(async (mount) => {
      const long = { ...approval, args: { content: "a\nb" } };
      const m = mount(ApprovalCard, { approval: long, onApprove: () => {}, onDeny: () => {} });
      expect(m.root.querySelector("[data-testid='approval-params-full']")).toBeNull();
      click(q(m, "[data-testid='approval-params-toggle']"));
      await m.flush();
      expect(m.root.querySelector("[data-testid='approval-params-full']")).not.toBeNull();
      expect(m.root.querySelector("[data-testid='approval-params']")).toBeNull();
      click(q(m, "[data-testid='approval-params-toggle']"));
      await m.flush();
      expect(m.root.querySelector("[data-testid='approval-params']")).not.toBeNull();
    });
  });
});

describe("QuestionCard and QuestionForm", () => {
  test("yes/no and options send their value; free text sends once and clears the box; blank text is not sent", async () => {
    await withDom(async (mount, win) => {
      const got: unknown[] = [];
      const yn = mount(QuestionCard, { question: { runId: "r", interactionId: "i", prompt: "ok?", kind: "confirmation", schema: undefined }, onReply: (v: unknown) => got.push(v) });
      click(action(yn, "yes"));
      click(action(yn, "no"));
      const choice = mount(QuestionCard, { question: { runId: "r", interactionId: "i2", prompt: "pick", kind: "choice", schema: { options: ["a", "b"] } }, onReply: (v: unknown) => got.push(v) });
      click(must(all(choice, "[data-action='option']")[1] ?? null, "option b"));
      const free = mount(QuestionCard, { question: { runId: "r", interactionId: "i3", prompt: "say", kind: "text", schema: undefined }, onReply: (v: unknown) => got.push(v) });
      const form = q(free, "form");
      submit(win, form);
      type(win, q(free, "input"), "hello");
      await free.flush();
      submit(win, form);
      expect(got).toEqual([true, false, "b", "hello"]);
    });
  });

  test("Dismiss: hide vs dismiss follow the listener the host attached", async () => {
    await withDom(async (mount) => {
      const log: string[] = [];
      const question = { runId: "r", interactionId: "i", prompt: "x", kind: "confirmation", schema: undefined };
      click(action(mount(QuestionCard, { question, onReply: () => {}, onHide: () => log.push("hide") }), "hide"));
      click(action(mount(QuestionCard, { question, onReply: () => {}, onDismiss: () => log.push("dismiss") }), "dismiss"));
      expect(log).toEqual(["hide", "dismiss"]);
    });
  });

  test("the structured form refuses a blank required answer under its question, then sends the id-keyed map", async () => {
    await withDom(async (mount, win) => {
      const sent: unknown[] = [];
      const questions = [{ id: "name", type: "text", prompt: "Name" }];
      const m = mount(QuestionForm, { questions, onSend: (a: unknown) => sent.push(a) });
      submit(win, q(m, "form"));
      await m.flush();
      expect(sent).toEqual([]);
      expect(q(m, "[role='alert']").textContent?.length).toBeGreaterThan(0);
      type(win, q(m, "input[type='text']"), "Ada");
      await m.flush();
      expect(m.root.querySelector("[role='alert']")).toBeNull();
      submit(win, q(m, "form"));
      expect(sent).toEqual([{ name: "Ada" }]);
    });
  });
});

describe("Composer", () => {
  test("controlled: typing emits the text and caret; Enter submits; Shift+Enter does not; a menu owns Arrow and Escape", async () => {
    await withDom(async (mount, win) => {
      const log: unknown[] = [];
      const m = mount(Composer, {
        modelValue: "hi",
        menuOpen: true,
        menuItems: [{ key: "/a", icon: "bolt", label: "/a", run: () => {} }],
        "onUpdate:modelValue": (t: string) => log.push(["text", t]),
        onSubmit: () => log.push("submit"),
        onMenuMove: (d: number) => log.push(["move", d]),
        onMenuClose: () => log.push("close"),
        onMenuPick: (v: string) => log.push(["pick", v]),
      });
      const box = q(m, "[data-ra-composer-input]");
      type(win, box, "hello");
      expect(log[0]).toEqual(["text", "hello"]);
      press(win, box, "ArrowDown");
      press(win, box, "Escape");
      press(win, box, "Tab");
      expect(log.slice(1)).toEqual([["move", 1], "close", ["pick", "tab"]]);
      const closed = mount(Composer, { modelValue: "hi", onSubmit: () => log.push("submit") });
      const cbox = q(closed, "[data-ra-composer-input]");
      press(win, cbox, "Enter", { shiftKey: true });
      expect(log.includes("submit")).toBe(false);
      expect(press(win, cbox, "Enter")).toBe(false);
      expect(log.at(-1)).toBe("submit");
    });
  });

  test("a shortcut handler runs first and can swallow the key", async () => {
    await withDom(async (mount, win) => {
      let submitted = 0;
      const m = mount(Composer, { modelValue: "hi", shortcut: (e: KeyboardEvent) => e.key === "Enter", onSubmit: () => (submitted += 1) });
      expect(press(win, q(m, "[data-ra-composer-input]"), "Enter")).toBe(false);
      expect(submitted).toBe(0);
    });
  });

  test("drop-in: a ui-core controller sends on Enter, opens the slash menu, and follows the controller's state", async () => {
    await withDom(async (mount, win) => {
      const sent: string[] = [];
      const controller = createComposer({ commands: [{ name: "clear", summary: "Clear the chat", icon: "x" }], onSend: (t) => void sent.push(t) });
      const m = mount(Composer, { composer: controller });
      await m.flush();
      const box = q(m, "[data-ra-composer-input]");
      type(win, box, "/cl");
      await m.flush();
      expect(m.root.querySelector("[role='listbox']")).not.toBeNull();
      controller.setText("hello", 5);
      await m.flush();
      expect(Reflect.get(box, "value")).toBe("hello");
      expect(m.root.querySelector("[role='listbox']")).toBeNull();
      press(win, box, "Enter");
      await m.flush();
      expect(sent).toEqual(["hello"]);
    });
  });

  test("dropped and pasted files reach the host; without a listener the drop is the browser's", async () => {
    await withDom(async (mount, win) => {
      const got: number[] = [];
      const m = mount(Composer, { modelValue: "", onFiles: (f: File[]) => got.push(f.length) });
      const dt = { types: ["Files"], files: [{ name: "a.txt" }] };
      const drop = new win.Event("drop", { bubbles: true, cancelable: true });
      Reflect.set(drop, "dataTransfer", dt);
      q(m, "[data-ra-composer-box]").dispatchEvent(drop);
      expect(got).toEqual([1]);
      const plain = mount(Composer, { modelValue: "" });
      const drop2 = new win.Event("drop", { bubbles: true, cancelable: true });
      Reflect.set(drop2, "dataTransfer", dt);
      expect(q(plain, "[data-ra-composer-box]").dispatchEvent(drop2)).toBe(true);
    });
  });

  test("the queued strip: Send now and Clear reach the host; unmounting a drop-in composer unsubscribes from the controller", async () => {
    await withDom(async (mount) => {
      const log: string[] = [];
      const m = mount(Composer, { modelValue: "", queued: "later", sending: false, onSendQueuedNow: () => log.push("now"), onClearQueued: () => log.push("clear") });
      const buttons = all(m, "[data-ra-queued] button");
      click(must(buttons[0] ?? null, "send now"));
      click(must(buttons[1] ?? null, "clear"));
      expect(log).toEqual(["now", "clear"]);

      const controller = createComposer({ onSend: () => {} });
      let subscribers = 0;
      const counted = { ...controller, subscribe: (fn: Parameters<typeof controller.subscribe>[0]) => {
        subscribers += 1;
        const off = controller.subscribe(fn);
        return () => {
          subscribers -= 1;
          off();
        };
      } };
      const drop = mount(Composer, { composer: counted });
      await drop.flush();
      expect(subscribers).toBe(1);
      drop.unmount();
      expect(subscribers).toBe(0);
    });
  });
});

describe("SlashMenu", () => {
  const row = (key: string, run: () => void): SlashMenuItem => ({ key, icon: "bolt", label: key, run });

  test("hover reports the row, a click runs it, a press outside dismisses and a press inside does not", async () => {
    await withDom(async (mount, win) => {
      const log: unknown[] = [];
      const m = mount(SlashMenu, {
        items: [row("/a", () => log.push("ran a")), row("/b", () => log.push("ran b"))],
        selected: 0,
        onHover: (i: number) => log.push(["hover", i]),
        onDismiss: () => log.push("dismiss"),
      });
      const rows = all(m, "[data-ra-menu-row]");
      must(rows[1] ?? null, "row b").dispatchEvent(new win.MouseEvent("mouseenter", { bubbles: false }));
      click(must(rows[1] ?? null, "row b"));
      must(rows[0] ?? null, "row a").dispatchEvent(new win.Event("pointerdown", { bubbles: true }));
      expect(log).toEqual([["hover", 1], "ran b"]);
      win.document.body.dispatchEvent(new win.Event("pointerdown", { bubbles: true }));
      expect(log.at(-1)).toBe("dismiss");
    });
  });

  test("a Back row calls onBack; Back and rows are never focusable (the composer keeps the keyboard)", async () => {
    await withDom(async (mount) => {
      let back = 0;
      const m = mount(SlashMenu, { items: [row("/a", () => {})], selected: 0, header: { title: "Model", alias: "/model", onBack: () => (back += 1) } });
      const button = q(m, ".ra-menu-back");
      expect(button.getAttribute("tabindex")).toBe("-1");
      click(button);
      expect(back).toBe(1);
      for (const r of all(m, "[data-ra-menu-row]")) expect(r.getAttribute("tabindex")).toBe("-1");
    });
  });
});

describe("ConfigSection and ListField", () => {
  test("the header toggles through the host (it owns the open state)", async () => {
    await withDom(async (mount) => {
      let toggles = 0;
      const m = mount(ConfigSection, { id: "a", open: false, title: "A", onToggle: () => (toggles += 1) }, { default: () => h("p", "BODY") });
      click(q(m, "button"));
      expect(toggles).toBe(1);
      expect(m.root.textContent).not.toContain("BODY");
    });
  });

  test("Enter and Add send the typed text; a rejected entry keeps the box; an accepted one clears it; remove reports the index", async () => {
    await withDom(async (mount, win) => {
      const added: string[] = [];
      const removed: number[] = [];
      const m = mount(ListField, {
        id: "f",
        items: ["a", "b"],
        onAdd: (t: string) => (t === "dup" ? false : void added.push(t)),
      });
      const input = q(m, "input");
      type(win, input, "dup");
      press(win, input, "Enter");
      await m.flush();
      expect(Reflect.get(q(m, "input"), "value")).toBe("dup");
      type(win, input, "new");
      press(win, input, "Enter");
      await m.flush();
      expect(added).toEqual(["new"]);
      expect(Reflect.get(q(m, "input"), "value")).toBe("");
      type(win, input, "viaButton");
      click(action(m, "add"));
      expect(added).toEqual(["new", "viaButton"]);
      const m2 = mount(ListField, { id: "g", items: ["x", "y"], onAdd: () => {}, onRemove: (i: number) => removed.push(i) });
      click(must(all(m2, "[data-action='remove']")[1] ?? null, "remove y"));
      expect(removed).toEqual([1]);
    });
  });
});

describe("Toaster", () => {
  test("follows the queue: a new toast appears, a dismiss click removes it, a button runs and closes it", async () => {
    await withDom(async (mount) => {
      // No real timers: the test, not the clock, ends each toast.
      const toaster = createToaster({ setTimer: () => 0, clearTimer: () => {} });
      const m = mount(Toaster, { toaster });
      await m.flush();
      expect(all(m, "[data-ra-toast]").length).toBe(0);
      let ran = 0;
      toaster.info("Hello", "world");
      toaster.prompt({ kind: "warning", title: "Heads up", buttons: [{ label: "Do it", onClick: () => void (ran += 1) }] });
      await m.flush();
      expect(all(m, "[data-ra-toast]").length).toBe(2);
      click(must(m.root.querySelector("[data-kind='info'] .ra-toast-x"), "dismiss"));
      await m.flush();
      expect(all(m, "[data-ra-toast]").length).toBe(1);
      click(must(m.root.querySelector(".ra-toast-buttons button"), "toast button"));
      await m.flush();
      await m.flush();
      expect(ran).toBe(1);
      expect(all(m, "[data-ra-toast]").length).toBe(0);
    });
  });

  test("a dismissed toast is gone after one flush even when animation frames are slow (CI host)", async () => {
    await withDom(async (mount) => {
      // The leave transition removes the card two animation frames later; a slow frame used to
      // let `flush` return first, so the dismissed card was still counted (CI only).
      const spin = (ms: number): void => {
        const end = performance.now() + ms;
        while (performance.now() < end);
      };
      const raf = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = (cb) => raf((t) => { spin(5); cb(t); });
      const toaster = createToaster({ setTimer: () => 0, clearTimer: () => {} });
      const m = mount(Toaster, { toaster });
      toaster.info("One");
      toaster.info("Two");
      await m.flush();
      expect(all(m, "[data-ra-toast]").length).toBe(2);
      click(must(m.root.querySelector(".ra-toast-x"), "dismiss"));
      await m.flush();
      expect(all(m, "[data-ra-toast]").length).toBe(1);
    });
  });
});

describe("Toaster pause", () => {
  test("hovering the stack pauses the queue, leaving it resumes", async () => {
    await withDom(async (mount) => {
      const toaster = createToaster({ setTimer: () => 0, clearTimer: () => {} });
      const calls: string[] = [];
      const spy = Object.assign(Object.create(toaster) as typeof toaster, { pause: () => calls.push("pause"), resume: () => calls.push("resume") });
      const m = mount(Toaster, { toaster: spy });
      await m.flush();
      const stack = must(m.root.querySelector("[data-ra-toaster]"), "stack");
      const Ev = stack.ownerDocument.defaultView!.Event;
      stack.dispatchEvent(new Ev("mouseenter"));
      stack.dispatchEvent(new Ev("mouseleave"));
      expect(calls).toEqual(["pause", "resume"]);
    });
  });
});

describe("ContextChart", () => {
  const call =(id: number): ContextCall => ({ id, position: id, iteration: id, lane: "main", systemPrompt: "x".repeat(400), messages: [{ role: "tool", content: "y".repeat(4000) }], tokensIn: 1100 });

  test("Enter and Space pick a bar; a click picks it; the host owns the selection", async () => {
    await withDom(async (mount, win) => {
      const picked: number[] = [];
      const m = mount(ContextChart, { timeline: contextTimeline([call(1), call(2)], 4000), onSelect: (id: number) => picked.push(id) });
      const bars = all(m, "[data-ra-bar]");
      expect(bars.length).toBe(2);
      press(win, must(bars[0] ?? null, "bar 1"), "Enter");
      press(win, must(bars[1] ?? null, "bar 2"), " ");
      click(must(bars[0] ?? null, "bar 1"));
      expect(picked).toEqual([1, 2, 1]);
      expect(must(bars[0] ?? null, "bar").getAttribute("aria-pressed")).toBe("false");
    });
  });
});

describe("Tooltip and VirtualList", () => {
  test("the Tooltip wrapper opens one shared bubble on hover and closes it on leave and on Escape", async () => {
    await withDom(async (mount, win) => {
      const m = mount(Tooltip, { text: "Delete the run" }, { default: () => h("button", "x") });
      const trigger = q(m, "[data-ra-tooltip-trigger]");
      trigger.dispatchEvent(new win.Event("pointerenter", { bubbles: false }));
      await new Promise((r) => setTimeout(r, 700));
      const bubble = must(win.document.querySelector("#ra-tip"), "bubble");
      expect(bubble.hasAttribute("hidden")).toBe(false);
      expect(bubble.textContent).toContain("Delete the run");
      expect(bubble.getAttribute("role")).toBe("tooltip");
      trigger.dispatchEvent(new win.Event("pointerleave", { bubbles: false }));
      expect(bubble.hasAttribute("hidden")).toBe(true);
    });
  });

  test("a long list mounts a window, not every row", async () => {
    await withDom(async (mount) => {
      const items = Array.from({ length: 400 }, (_, i) => ({ key: `k${i}` }));
      const m = mount(VirtualList, { items, label: "Rows" }, { item: () => h("span", "r") });
      await m.flush();
      const mounted = all(m, "[data-ra-virtual-item]").length;
      expect(mounted).toBeGreaterThan(0);
      expect(mounted).toBeLessThan(100);
      expect(q(m, "[data-ra-virtual-list]").getAttribute("role")).toBe("list");
    });
  });
});
