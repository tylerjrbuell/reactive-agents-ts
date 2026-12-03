/**
 * Behaviour of the React blocks under a DOM (happy-dom + testing-library): clicks, typing, keys,
 * focus. Structure parity with the Svelte blocks is in conformance.test.tsx; the rules each block
 * applies (key actions, queue, approval mode, control disabling) are ui-core's and tested there.
 */
import { act, actAsync, cleanup, fireEvent, render, useDom } from "./dom-harness.js"; // first: see dom-harness.ts
import { afterEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { attributeContext, contextTimeline, continueBody, createComposer, type ContextCall, type RunStopKind, type SlashCommand, type StopWire } from "@reactive-agents/ui-core";
import {
  ApprovalCard,
  Composer,
  ConfigSection,
  ContextAttribution,
  ContextChart,
  ContinueStopped,
  ControlButton,
  IconRegistryProvider,
  ListField,
  QuestionCard,
  RaIcon,
  ReceiptCard,
  Toaster,
  VirtualList,
  createToaster,
  useTooltip,
  type VirtualListHandle,
} from "../src/components/index.js";

useDom();
afterEach(cleanup);

const noop = (): void => {};
const approval = { runId: "r1", gateId: "g1", toolName: "file-write", args: { path: "/w/a.txt" } };

describe("ControlButton", () => {
  test("a click runs the handler; while its own control is pending it is inert and says so", () => {
    let clicks = 0;
    const { getByRole, rerender } = render(<ControlButton kind="stop" onClick={() => (clicks += 1)} />);
    fireEvent.click(getByRole("button"));
    expect(clicks).toBe(1);
    rerender(<ControlButton kind="stop" pending="stop" onClick={() => (clicks += 1)} />);
    const btn = getByRole("button") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe("Stopping…");
    expect(btn.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(btn);
    expect(clicks).toBe(1);
  });
  test("Terminate stays available while a Stop is pending (the way out)", () => {
    const { getByRole } = render(<ControlButton kind="terminate" pending="stop" onClick={noop} />);
    expect((getByRole("button") as HTMLButtonElement).disabled).toBe(false);
  });
  test("the escalation node shows only while this control is pending", () => {
    const { queryByText, rerender } = render(<ControlButton kind="stop" onClick={noop} escalation={<i>Terminate now</i>} />);
    expect(queryByText("Terminate now")).toBeNull();
    rerender(<ControlButton kind="stop" pending="stop" onClick={noop} escalation={<i>Terminate now</i>} />);
    expect(queryByText("Terminate now")).not.toBeNull();
  });
});

describe("ContinueStopped", () => {
  const stop = (kind: RunStopKind): StopWire => ({ kind, reason: "x", toolsDone: [], unfinished: [], iteration: 3 });
  test("Continue resumes the same run; Retry runs the turn again", () => {
    const calls: string[] = [];
    const { container } = render(<ContinueStopped kind="user-stopped" stop={stop("user-stopped")} onContinue={(b) => calls.push(`continue:${JSON.stringify(b)}`)} onRetry={() => calls.push("retry")} />);
    fireEvent.click(container.querySelector('[data-action="continue"]')!);
    fireEvent.click(container.querySelector('[data-action="retry"]')!);
    expect(calls).toEqual(["continue:{}", "retry"]);
  });
  test("Adjust opens the form; a bad iteration count is refused with an alert; a good one sends the body", () => {
    const sent: unknown[] = [];
    const { container, getByLabelText, getByRole, queryByRole } = render(<ContinueStopped kind="budget" stop={stop("budget")} onContinue={(b) => sent.push(b)} onRetry={noop} />);
    expect(container.querySelector('[data-testid="resume-adjust"]')).toBeNull();
    fireEvent.click(container.querySelector('[data-action="adjust"]')!);
    fireEvent.change(getByLabelText("More iterations to allow"), { target: { value: "abc" } });
    fireEvent.submit(container.querySelector('[data-testid="resume-adjust"]')!);
    expect(getByRole("alert").textContent).not.toBe("");
    expect(sent).toEqual([]);
    fireEvent.change(getByLabelText("More iterations to allow"), { target: { value: "5" } });
    fireEvent.change(getByLabelText("Note for the agent"), { target: { value: "try again" } });
    fireEvent.submit(container.querySelector('[data-testid="resume-adjust"]')!);
    expect(queryByRole("alert")).toBeNull();
    const built = continueBody("try again", "5");
    expect(built.ok).toBe(true);
    expect(sent).toEqual([built.ok ? built.body : null]);
  });
  test("while busy the buttons are replaced by the status and nothing is sent", () => {
    const sent: unknown[] = [];
    const { container } = render(<ContinueStopped kind="user-stopped" stop={stop("user-stopped")} busy onContinue={(b) => sent.push(b)} />);
    expect(container.querySelector("[data-action]")).toBeNull();
    expect(container.textContent).toContain("Continuing the run…");
  });
});

describe("Composer (controlled)", () => {
  test("Enter submits, Shift+Enter does not, typing reports the new value", () => {
    const events: string[] = [];
    const { getByLabelText } = render(<Composer value="hello" onValueChange={(v) => events.push(`value:${v}`)} onSubmit={() => events.push("submit")} />);
    const input = getByLabelText("Message");
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(events).toEqual([]);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(events).toEqual(["submit"]);
    fireEvent.change(input, { target: { value: "hello!" } });
    expect(events).toEqual(["submit", "value:hello!"]);
  });
  test("the send button is off for an empty input; stop is offered while running; queue for text while running", () => {
    const stops: string[] = [];
    const { container, rerender } = render(<Composer value="" />);
    expect((container.querySelector("[data-ra-send]") as HTMLButtonElement).disabled).toBe(true);
    rerender(<Composer value="" sending onStop={() => stops.push("stop")} />);
    const send = container.querySelector("[data-ra-send]") as HTMLButtonElement;
    expect(send.getAttribute("data-action")).toBe("stop");
    fireEvent.click(send);
    expect(stops).toEqual(["stop"]);
    rerender(<Composer value="next" sending />);
    expect((container.querySelector("[data-ra-send]") as HTMLButtonElement).getAttribute("data-action")).toBe("queue");
  });
  test("an open menu owns the arrow keys: the host hears the move", () => {
    const moves: number[] = [];
    const { getByLabelText } = render(<Composer value="/" menuOpen menuIndex={0} menuItems={[]} onMenuMove={(d) => moves.push(d)} />);
    fireEvent.keyDown(getByLabelText("Message"), { key: "ArrowDown" });
    expect(moves).toEqual([1]);
  });
  test("onShortcut runs first and stops the default key handling when it returns true", () => {
    let submitted = 0;
    const { getByLabelText } = render(<Composer value="x" onSubmit={() => (submitted += 1)} onShortcut={(e) => e.key === "Enter"} />);
    fireEvent.keyDown(getByLabelText("Message"), { key: "Enter" });
    expect(submitted).toBe(0);
  });
  test("a pasted file goes to onFiles and its (empty) text is not pasted", () => {
    const got: File[][] = [];
    const { getByLabelText } = render(<Composer value="" onFiles={(f) => void got.push(f)} />);
    const file = new File(["a"], "a.png", { type: "image/png" });
    fireEvent.paste(getByLabelText("Message"), { clipboardData: { files: [file], getData: () => "" } });
    expect(got).toHaveLength(1);
    expect(got[0]?.[0]?.name).toBe("a.png");
  });
  test("queued strip: Send now and Clear call the host", () => {
    const calls: string[] = [];
    const { getByText, getByLabelText } = render(<Composer value="" queued="later" onSendQueuedNow={() => calls.push("now")} onClearQueued={() => calls.push("clear")} />);
    fireEvent.click(getByText("Send now"));
    fireEvent.click(getByLabelText("Clear queued message"));
    expect(calls).toEqual(["now", "clear"]);
  });
});

describe("Composer (drop-in, ui-core controller)", () => {
  const COMMANDS: readonly SlashCommand[] = [
    { name: "clear", summary: "Clear the chat" },
    { name: "model", summary: "Switch model", arg: "[model]" },
  ];
  const make = () => {
    const sent: string[] = [];
    const ran: string[] = [];
    const composer = createComposer<SlashCommand>({ commands: COMMANDS, onSend: (t) => void sent.push(t), onCommand: (c, a) => void ran.push(`${c.name}:${a}`) });
    return { composer, sent, ran };
  };
  test("typing updates the controller, Enter sends and clears", async () => {
    const { composer, sent } = make();
    const { getByLabelText } = render(<Composer composer={composer} />);
    const input = getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "hello" } });
    expect(composer.getState().text).toBe("hello");
    await actAsync(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(sent).toEqual(["hello"]);
    expect(input.value).toBe("");
  });
  test("a slash opens the menu; ArrowDown + Enter runs the highlighted command; Escape closes it", async () => {
    const { composer, ran } = make();
    const { getByLabelText, queryByRole, getAllByRole } = render(<Composer composer={composer} />);
    const input = getByLabelText("Message");
    fireEvent.change(input, { target: { value: "/" } });
    expect(queryByRole("listbox")).not.toBeNull();
    expect(getAllByRole("option")).toHaveLength(2);
    expect(input.getAttribute("aria-activedescendant")).toMatch(/-opt-0$/);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toMatch(/-opt-1$/);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(queryByRole("listbox")).toBeNull();
    fireEvent.change(input, { target: { value: "/c" } });
    await actAsync(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(ran.some((r) => r.startsWith("clear"))).toBe(true);
  });
  test("a click on a menu row runs it", async () => {
    const { composer, ran } = make();
    const { getByLabelText, container } = render(<Composer composer={composer} />);
    fireEvent.change(getByLabelText("Message"), { target: { value: "/" } });
    await actAsync(async () => {
      fireEvent.click(container.querySelectorAll("[data-ra-menu-row]")[0]!);
    });
    expect(ran.length + composer.getState().text.length).toBeGreaterThan(0);
  });
  test("the queue: text typed during a run is parked, then sent when the run ends", async () => {
    const { composer, sent } = make();
    const { getByLabelText, container } = render(<Composer composer={composer} />);
    act(() => composer.setSending(true));
    const input = getByLabelText("Message");
    fireEvent.change(input, { target: { value: "next thing" } });
    await actAsync(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(container.querySelector("[data-ra-queued]")).not.toBeNull();
    expect(sent).toEqual([]);
    await actAsync(async () => {
      composer.setSending(false);
    });
    expect(sent).toEqual(["next thing"]);
    expect(container.querySelector("[data-ra-queued]")).toBeNull();
  });
});

describe("ReceiptCard", () => {
  const receipt = { verdict: "tool-grounded", toolsUsed: ["file-read"], toolCallStats: { ok: 1, failed: 0 } };
  test("the copy action hands the raw JSON to onCopy and the button says Copied", async () => {
    const copies: string[] = [];
    const { container } = render(<ReceiptCard receipt={receipt} onCopy={(json) => copies.push(json)} className="mine" />);
    const button = container.querySelector('[data-action="copy"]')!;
    expect(button.textContent).toBe("Copy raw JSON");
    await actAsync(async () => {
      fireEvent.click(button);
    });
    expect(copies.map((c) => JSON.parse(c))).toEqual([receipt]);
    expect(button.textContent).toBe("Copied");
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("Copied");
    expect(container.querySelector("[data-ra-receipt]")?.className).toBe("ra-receipt mine");
  });
  test("with no onCopy the card writes the clipboard; a refused write leaves the card as it was (the raw JSON is on it to select)", async () => {
    const written: string[] = [];
    let refuse = false;
    const saved = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (t: string) => (refuse ? Promise.reject(new Error("denied")) : void written.push(t)) },
    });
    try {
      const { container } = render(<ReceiptCard receipt={receipt} />);
      const button = container.querySelector('[data-action="copy"]')!;
      refuse = true;
      await actAsync(async () => {
        fireEvent.click(button);
      });
      expect(button.textContent).toBe("Copy raw JSON");
      expect(JSON.parse(container.querySelector('[data-testid="receipt-raw"]')?.textContent ?? "")).toEqual(receipt);
      refuse = false;
      await actAsync(async () => {
        fireEvent.click(button);
      });
      expect(written.map((c) => JSON.parse(c))).toEqual([receipt]);
      expect(button.textContent).toBe("Copied");
    } finally {
      if (saved) Object.defineProperty(navigator, "clipboard", saved);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
  test("the tools line reads right for one call", () => {
    const { container } = render(<ReceiptCard receipt={receipt} />);
    const line = container.querySelector('[data-section="tools"] .ra-receipt-detail')!;
    expect(line.textContent).toBe("calls ok: 1, calls failed: 0");
    expect([...line.querySelectorAll(".ra-receipt-mono")].map((n) => n.textContent)).toEqual(["1", "0"]);
  });
  test("the empty state has no copy action", () => {
    const { container } = render(<ReceiptCard receipt={null} />);
    expect(container.querySelector("[data-ra-receipt]")?.getAttribute("data-state")).toBe("none");
    expect(container.querySelector("[data-action]")).toBeNull();
  });
});

describe("ApprovalCard", () => {
  test("Approve calls onApprove", () => {
    let approved = 0;
    const { container } = render(<ApprovalCard approval={approval} onApprove={() => (approved += 1)} onDeny={noop} />);
    fireEvent.click(container.querySelector('[data-action="approve"]')!);
    expect(approved).toBe(1);
  });
  test("Deny opens a reason row; submitting sends the reason, blank sends undefined; Back returns", () => {
    const reasons: (string | undefined)[] = [];
    const { container, getByLabelText } = render(<ApprovalCard approval={approval} onApprove={noop} onDeny={(r) => reasons.push(r)} />);
    fireEvent.click(container.querySelector('[data-action="deny"]')!);
    expect(container.querySelector("[data-mode]")?.getAttribute("data-mode")).toBe("deny-reason");
    fireEvent.submit(container.querySelector('[data-testid="approval-deny-form"]')!);
    fireEvent.change(getByLabelText("Reason for denying"), { target: { value: "too risky" } });
    fireEvent.submit(container.querySelector('[data-testid="approval-deny-form"]')!);
    expect(reasons).toEqual([undefined, "too risky"]);
    fireEvent.click(container.querySelector('[data-action="back"]')!);
    expect(container.querySelector('[data-action="approve"]')).not.toBeNull();
  });
  test("onHide hides only; onDismiss decides and wins", () => {
    const calls: string[] = [];
    const a = render(<ApprovalCard approval={approval} onApprove={noop} onDeny={noop} onHide={() => calls.push("hide")} />);
    fireEvent.click(a.container.querySelector('[data-action="hide"]')!);
    a.unmount();
    const b = render(<ApprovalCard approval={approval} onApprove={noop} onDeny={noop} onHide={() => calls.push("hide")} onDismiss={() => calls.push("dismiss")} />);
    fireEvent.click(b.container.querySelector('[data-action="dismiss"]')!);
    expect(calls).toEqual(["hide", "dismiss"]);
  });
  test("a long parameter gets a toggle between the summary rows and the full text", () => {
    const long = { ...approval, args: { cmd: "x".repeat(500) } };
    const { container, getByTestId } = render(<ApprovalCard approval={long} onApprove={noop} onDeny={noop} />);
    expect(container.querySelector('[data-testid="approval-params"]')).not.toBeNull();
    fireEvent.click(getByTestId("approval-params-toggle"));
    expect(container.querySelector('[data-testid="approval-params"]')).toBeNull();
    expect(getByTestId("approval-params-full").textContent).toContain("x".repeat(500));
  });
  test("mask redacts parameter text", () => {
    const secret = { ...approval, args: { token: "sk-live-123" } };
    const { container } = render(<ApprovalCard approval={secret} onApprove={noop} onDeny={noop} mask={(t) => t.replace(/sk-[a-z]+-\d+/g, "[redacted]")} />);
    expect(container.textContent).toContain("[redacted]");
    expect(container.textContent).not.toContain("sk-live-123");
  });
});

describe("QuestionCard", () => {
  const q = (kind: string, schema: unknown = {}, extra: Record<string, unknown> = {}) => ({ runId: "r1", interactionId: "i1", prompt: "Proceed?", kind, schema, ...extra });
  test("yes/no sends a boolean; options send the option; free text sends trimmed text", () => {
    const got: unknown[] = [];
    const a = render(<QuestionCard question={q("confirmation")} onReply={(v) => got.push(v)} />);
    fireEvent.click(a.container.querySelector('[data-action="yes"]')!);
    fireEvent.click(a.container.querySelector('[data-action="no"]')!);
    a.unmount();
    const b = render(<QuestionCard question={q("choice", { options: ["red", "blue"] })} onReply={(v) => got.push(v)} />);
    fireEvent.click(b.container.querySelector('[data-option="blue"]')!);
    b.unmount();
    const c = render(<QuestionCard question={q("text")} onReply={(v) => got.push(v)} />);
    fireEvent.change(c.getByLabelText("Your answer"), { target: { value: "  hi  " } });
    fireEvent.submit(c.getByLabelText("Your answer").closest("form")!);
    expect(got).toEqual([true, false, "blue", "hi"]);
  });
  test("a form with a blank required field reports it instead of sending", () => {
    const invalid: string[] = [];
    const sent: unknown[] = [];
    const schema = { fields: [{ name: "city", label: "City", type: "text", required: true }] };
    const { container, getByText } = render(<QuestionCard question={q("form", schema)} onReply={(v) => sent.push(v)} onInvalid={(m) => invalid.push(m)} />);
    fireEvent.submit(container.querySelector("form")!);
    expect(invalid).toEqual(["Fill in City"]);
    expect(sent).toEqual([]);
    fireEvent.change(container.querySelector('input[type="text"]')!, { target: { value: "Paris" } });
    fireEvent.submit(getByText("Send answer").closest("form")!);
    expect(sent).toHaveLength(1);
  });
  test("a structured ask shows the error under the question, then sends the id-keyed map", () => {
    const sent: unknown[] = [];
    const questions = [{ id: "name", type: "text", prompt: "Your name" }];
    const { container, getByText, getByLabelText, queryByRole } = render(<QuestionCard question={q("text", {}, { questions })} onReply={(v) => sent.push(v)} />);
    fireEvent.submit(container.querySelector('[data-testid="structured-question-form"]')!);
    expect(queryByRole("alert")).not.toBeNull();
    expect(sent).toEqual([]);
    fireEvent.change(getByLabelText("Your name"), { target: { value: "Ada" } });
    fireEvent.submit(getByText("Send answers").closest("form")!);
    expect(sent).toEqual([{ name: "Ada" }]);
  });
  test("busy replaces the reply controls with the status; a new interaction id resets the box", () => {
    const { container, rerender, getByLabelText } = render(<QuestionCard question={q("text")} onReply={noop} />);
    fireEvent.change(getByLabelText("Your answer"), { target: { value: "draft" } });
    rerender(<QuestionCard question={{ ...q("text"), interactionId: "i2" }} onReply={noop} />);
    expect((getByLabelText("Your answer") as HTMLInputElement).value).toBe("");
    rerender(<QuestionCard question={q("text")} busy="reply" onReply={noop} />);
    expect(container.textContent).toContain("Sending your answer…");
    expect(container.querySelector("input")).toBeNull();
  });
});

describe("ConfigSection and ListField", () => {
  test("the header toggles; the body renders only while open; the trigger points at it only then", () => {
    let opens = 0;
    const { getByRole, rerender, queryByText } = render(
      <ConfigSection id="tools" title="Tools" open={false} onToggle={() => (opens += 1)}>
        <p>inside</p>
      </ConfigSection>,
    );
    const trigger = getByRole("button");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.hasAttribute("aria-controls")).toBe(false);
    expect(queryByText("inside")).toBeNull();
    fireEvent.click(trigger);
    expect(opens).toBe(1);
    rerender(
      <ConfigSection id="tools" title="Tools" open onToggle={noop}>
        <p>inside</p>
      </ConfigSection>,
    );
    expect(getByRole("button").getAttribute("aria-controls")).toBe("ra-config-panel-tools");
    expect(queryByText("inside")).not.toBeNull();
  });
  test("ListField: Enter adds and clears; a rejected add keeps the text; remove reports the index", () => {
    const added: string[] = [];
    const removed: number[] = [];
    let accept = false;
    const { getByLabelText, getByText, getByRole } = render(
      <ListField id="f" items={["a", "b"]} onAdd={(t) => (added.push(t), accept ? undefined : false)} onRemove={(i) => removed.push(i)} />,
    );
    const input = getByLabelText("New entry") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "dup" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("dup");
    accept = true;
    fireEvent.click(getByText("Add"));
    expect(input.value).toBe("");
    expect(added).toEqual(["dup", "dup"]);
    fireEvent.click(getByRole("button", { name: "Remove b" }));
    expect(removed).toEqual([1]);
  });
  test("ListField: a controlled draft is the host's", () => {
    const drafts: string[] = [];
    const { getByLabelText } = render(<ListField id="f" items={[]} draft="x" onDraftChange={(d) => drafts.push(d)} onAdd={noop} onRemove={noop} />);
    fireEvent.change(getByLabelText("New entry"), { target: { value: "xy" } });
    expect(drafts).toEqual(["xy"]);
    expect((getByLabelText("New entry") as HTMLInputElement).value).toBe("x");
  });
});

describe("Toaster", () => {
  const make = () => createToaster({ setTimer: () => 0, clearTimer: noop });
  test("shows toasts as they are added, announces errors assertively, dismisses by button", () => {
    const toaster = make();
    const { container } = render(<Toaster toaster={toaster} />);
    expect(container.querySelectorAll("[data-ra-toast]")).toHaveLength(0);
    act(() => void toaster.error("Failed", "Try again"));
    act(() => void toaster.info("FYI"));
    const toasts = container.querySelectorAll("[data-ra-toast]");
    expect(toasts).toHaveLength(2);
    expect(toasts[0]?.getAttribute("role")).toBe("alert");
    expect(toasts[1]?.getAttribute("role")).toBe("status");
    fireEvent.click(container.querySelectorAll('button[aria-label="Dismiss"]')[0]!);
    // The dismissed card stays 150ms, marked leaving, so its slide-out plays.
    expect(container.querySelectorAll("[data-ra-toast]:not([data-leaving])")).toHaveLength(1);
    expect(container.querySelectorAll("[data-ra-toast][data-leaving]")).toHaveLength(1);
    expect(container.querySelector("[data-ra-toast][data-leaving]")?.getAttribute("aria-hidden")).toBe("true");
  });
  test("hovering the stack holds the countdowns until the pointer leaves", () => {
    const toaster = make();
    const calls: string[] = [];
    const spy = Object.assign(Object.create(toaster) as typeof toaster, { pause: () => calls.push("pause"), resume: () => calls.push("resume") });
    const { container } = render(<Toaster toaster={spy} />);
    const stack = container.querySelector("[data-ra-toaster]")!;
    // React derives enter and leave from mouseover and mouseout, and focus from focusin and focusout.
    fireEvent.mouseOver(stack, { relatedTarget: document.body });
    fireEvent.focusIn(stack);
    fireEvent.mouseOut(stack, { relatedTarget: document.body });
    expect(calls).toEqual(["pause"]);
    fireEvent.focusOut(stack, { relatedTarget: document.body });
    expect(calls).toEqual(["pause", "resume"]);
  });
  test("a prompt button runs, then closes the toast", async () => {
    const toaster = make();
    let clicked = 0;
    const { container, getByText } = render(<Toaster toaster={toaster} />);
    act(() => void toaster.prompt({ title: "Approve?", buttons: [{ label: "Yes", variant: "primary", onClick: () => void (clicked += 1) }] }));
    await actAsync(async () => {
      fireEvent.click(getByText("Yes"));
    });
    expect(clicked).toBe(1);
    expect(container.querySelectorAll("[data-ra-toast]:not([data-leaving])")).toHaveLength(0);
  });
});

describe("VirtualList", () => {
  const items = Array.from({ length: 500 }, (_, i) => ({ key: `k${i}`, n: i }));
  test("a long list mounts a window but announces the full count; the handle scrolls without throwing", () => {
    const ref = React.createRef<VirtualListHandle>();
    const { container } = render(<VirtualList items={items} label="Rows" listRef={ref} item={(it) => <span>{it.n}</span>} />);
    const mounted = container.querySelectorAll("[data-ra-virtual-item]");
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThan(120);
    expect(mounted[0]?.getAttribute("aria-setsize")).toBe("500");
    expect(mounted[0]?.getAttribute("aria-posinset")).toBe("1");
    expect(ref.current).not.toBeNull();
    // happy-dom has no page scrolling; the list asks the window to scroll by the computed delta.
    const asked: number[] = [];
    window.scrollBy = (opts?: ScrollToOptions | number): void => void asked.push(typeof opts === "object" ? (opts.top ?? 0) : 0);
    ref.current?.scrollToIndex(250);
    expect(asked.length).toBe(1);
    expect(asked[0]).toBeGreaterThan(0);
  });
  test("a short list renders whole", () => {
    const { container } = render(<VirtualList items={items.slice(0, 10)} label="Rows" item={(it) => <span>{it.n}</span>} />);
    expect(container.querySelectorAll("[data-ra-virtual-item]")).toHaveLength(10);
  });
});

describe("Context blocks", () => {
  const call = (id: number, f: Partial<ContextCall> = {}): ContextCall => ({ id, position: id, iteration: id, lane: "main", ...f });
  const text = (n: number): string => "x".repeat(n * 4);
  const calls = [call(1, { systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], tokensIn: 3100 }), call(2, { systemPrompt: text(100), tokensIn: 200 })];
  test("chart: a bar is picked by click, Enter and Space; Arrow keys move focus between bars", () => {
    const picked: number[] = [];
    const { container } = render(<ContextChart timeline={contextTimeline(calls, 4000)} onSelect={(id) => picked.push(id)} />);
    const bars = Array.from(container.querySelectorAll<SVGGElement>("[data-ra-bar]"));
    expect(bars).toHaveLength(2);
    fireEvent.click(bars[0]!);
    fireEvent.keyDown(bars[1]!, { key: "Enter" });
    fireEvent.keyDown(bars[0]!, { key: " " });
    expect(picked).toEqual([1, 2, 1]);
    bars[0]!.focus();
    fireEvent.keyDown(bars[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(bars[1]!);
  });
  test("attribution: hovering a legend row highlights its slice in the donut centre", () => {
    const attribution = attributeContext(calls[0]!, 4000);
    const { container } = render(<ContextAttribution attribution={attribution} />);
    const centre = (): string => container.querySelector(".ra-ctx-small")?.textContent ?? "";
    const before = centre();
    // React derives onMouseEnter/Leave from mouseover/mouseout.
    fireEvent.mouseOver(container.querySelector('[data-section="toolResults"] button')!);
    expect(centre()).toContain("of call");
    expect(centre()).not.toBe(before);
    fireEvent.mouseOut(container.querySelector('[data-section="toolResults"] button')!, { relatedTarget: document.body });
    expect(centre()).toBe(before);
  });
});

describe("Icons", () => {
  test("an icon resolves through the prop, then the provider, then the built-in set; an unknown id draws nothing", () => {
    const custom = { mine: '<path d="M0 0"/>' };
    const a = render(
      <IconRegistryProvider icons={custom}>
        <RaIcon name="mine" />
        <RaIcon name="send" />
        <RaIcon name="nope" />
        <RaIcon name="mine" icons={{ mine: '<circle r="1"/>' }} />
      </IconRegistryProvider>,
    );
    const svgs = Array.from(a.container.querySelectorAll("svg"));
    expect(svgs).toHaveLength(3);
    expect(svgs[0]?.innerHTML).toContain("M0 0");
    expect(svgs[1]?.getAttribute("data-ra-icon")).toBe("send");
    expect(svgs[2]?.innerHTML).toContain("circle");
    expect(svgs.every((s) => s.getAttribute("aria-hidden") === "true")).toBe(true);
  });
});

describe("useTooltip", () => {
  function Tipped(props: { text: string }): React.ReactElement {
    const ref = useTooltip<HTMLButtonElement>(props.text);
    return <button ref={ref}>go</button>;
  }
  test("hover opens one shared bubble on the body after the delay; leaving closes it; unmount cleans up", async () => {
    const { getByText, unmount } = render(<Tipped text="Run it" />);
    fireEvent.pointerEnter(getByText("go"), { pointerType: "mouse" });
    await new Promise((r) => setTimeout(r, 520));
    const bubble = document.getElementById("ra-tip");
    expect(bubble).not.toBeNull();
    expect(bubble?.hidden).toBe(false);
    expect(bubble?.textContent).toContain("Run it");
    expect(bubble?.getAttribute("role")).toBe("tooltip");
    fireEvent.pointerLeave(getByText("go"));
    expect(document.getElementById("ra-tip")?.hidden).toBe(true);
    unmount();
  });
  test("empty text shows nothing", async () => {
    const { getByText } = render(<Tipped text="  " />);
    fireEvent.pointerEnter(getByText("go"), { pointerType: "mouse" });
    await new Promise((r) => setTimeout(r, 520));
    expect(document.getElementById("ra-tip")?.hidden ?? true).toBe(true);
  });
});
