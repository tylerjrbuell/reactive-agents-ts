/**
 * Conformance: for the same input, each React block renders the same structure, `data-ra-*` hooks,
 * roles, aria attributes and text as the Svelte block of the same name. Both are server-rendered
 * (react-dom/server and the Svelte server compiler) and the HTML is reduced to a normalised outline:
 * element names in order, the hook attributes (`data-*`, `role`, `aria-*`, `type`, `disabled`, ...)
 * and the element's own text. Classes, styles and generated ids differ by design and are ignored
 * (id-reference attributes keep only "is set"). The ui-core view-model rules behind each block
 * (`approvalCardMode`, `resumeOfferOf`, `composerKeyAction`, ...) are tested once in ui-core.
 */
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { attributeContext, contextFindings, contextTimeline, createComposerNotice, createToastQueue, type ContextCall, type RunStopKind, type SlashMenuItem, type StopWire } from "@reactive-agents/ui-core";
import { htmlSnippet, htmlSnippetOf, registerSvelteLoader, renderToHtml } from "../../svelte/tests/render.js";
import { parseHtml } from "../../svelte/tests/purify-env.js";
import {
  ApprovalCard,
  Composer,
  ComposerNotice,
  ConfigSection,
  ContextAttribution,
  ContextChart,
  ContextFindings,
  ContextGauge,
  ContinueStopped,
  ControlButton,
  FieldRow,
  ListField,
  QuestionCard,
  QuestionForm,
  QuestionReply,
  ReceiptCard,
  SlashMenu,
  Toaster,
  VirtualList,
} from "../src/components/index.js";
import { Markdown } from "../src/markdown/index.js";

registerSvelteLoader();
const S = await import("../../svelte/src/components/index.js");
const SMarkdown = (await import("../../svelte/src/markdown/index.js")).Markdown;

const KEEP = /^(data-|role$|aria-|type$|disabled$|href$|checked$|open$|scope$|inputmode$|maxlength$|placeholder$|list$|name$|target$|rel$)/;
const ID_REF = /^(aria-controls|aria-labelledby|aria-describedby|aria-activedescendant|aria-owns)$/;

/** The element outline of an HTML string, one line per element (depth, name, hook attributes, own text). */
function outline(html: string): string[] {
  const root = parseHtml(html);
  const lines: string[] = [];
  const walk = (el: Element, depth: number): void => {
    const attrs = Array.from(el.attributes)
      .filter((a) => KEEP.test(a.name) && a.name !== "data-svelte-h")
      // Svelte spreads render a bare hook as `data-ra-x="true"`; a literal one as `data-ra-x=""`. Both mean "present".
      .map((a) => `${a.name}=${ID_REF.test(a.name) ? "#" : /^data-ra-/.test(a.name) && a.value === "true" ? "" : a.value}`)
      .sort();
    const own = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => n.textContent ?? "")
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    lines.push(`${"  ".repeat(depth)}${el.localName}${attrs.length ? ` [${attrs.join(" ")}]` : ""}${own ? ` "${own}"` : ""}`);
    for (const child of Array.from(el.children)) walk(child, depth + 1);
  };
  for (const child of Array.from(root.children)) walk(child, 0);
  return lines;
}

const react = (el: React.ReactElement): string[] => outline(renderToStaticMarkup(el));
const svelte = (component: unknown, props: Record<string, unknown>): string[] => outline(renderToHtml(component as never, props as never));

const noop = (): void => {};
const approval = { runId: "r1", gateId: "g1", toolName: "file-write", args: { path: "/w/a.txt", content: "hello" } };
const longArgs = { runId: "r1", gateId: "g1", toolName: "shell", args: { cmd: "x".repeat(400), nested: { a: 1 } } };
const stop = (kind: RunStopKind): StopWire => ({
  kind,
  reason: "x",
  toolsDone: [{ tool: "web-search", calls: 2 }],
  unfinished: ["Draft the summary.", "Send it."],
  iteration: 3,
});
const row = (key: string, extra: Partial<SlashMenuItem> = {}): SlashMenuItem => ({ key, icon: "bolt", label: key, run: noop, ...extra });
const text = (tokens: number): string => "x".repeat(tokens * 4);
const call = (id: number, fields: Partial<ContextCall> = {}): ContextCall => ({ id, position: id, iteration: id, lane: "main", ...fields });
const calls = [
  call(1, { systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], tokensIn: 3100 }),
  call(2, { systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], tokensIn: 3300 }),
];

describe("ControlButton", () => {
  for (const kind of ["pause", "stop", "terminate"] as const) {
    for (const pending of [null, kind, kind === "stop" ? "pause" : "stop"] as const) {
      test(`${kind}, pending ${String(pending)}`, () => {
        expect(react(<ControlButton kind={kind} pending={pending} onClick={noop} />)).toEqual(svelte(S.ControlButton, { kind, pending, onclick: noop }));
      });
    }
  }
  test("icon only, custom label, disabled", () => {
    expect(react(<ControlButton kind="stop" iconOnly aria-label="Stop it" disabled onClick={noop} />)).toEqual(
      svelte(S.ControlButton, { kind: "stop", iconOnly: true, "aria-label": "Stop it", disabled: true, onclick: noop }),
    );
    expect(react(<ControlButton kind="pause" label="Hold" onClick={noop} />)).toEqual(svelte(S.ControlButton, { kind: "pause", label: "Hold", onclick: noop }));
  });
});

describe("ContinueStopped", () => {
  for (const kind of ["user-paused", "user-stopped", "budget", "error"] as const) {
    test(`${kind} with and without retry`, () => {
      expect(react(<ContinueStopped kind={kind} stop={stop(kind)} onContinue={noop} onRetry={noop} />)).toEqual(
        svelte(S.ContinueStopped, { kind, stop: stop(kind), onContinue: noop, onRetry: noop }),
      );
      expect(react(<ContinueStopped kind={kind} stop={stop(kind)} onContinue={noop} />)).toEqual(svelte(S.ContinueStopped, { kind, stop: stop(kind), onContinue: noop }));
    });
  }
  test("busy and error", () => {
    expect(react(<ContinueStopped kind="user-stopped" stop={stop("user-stopped")} busy onContinue={noop} />)).toEqual(
      svelte(S.ContinueStopped, { kind: "user-stopped", stop: stop("user-stopped"), busy: true, onContinue: noop }),
    );
    expect(react(<ContinueStopped kind="user-stopped" error="Send a new message instead." onContinue={noop} />)).toEqual(
      svelte(S.ContinueStopped, { kind: "user-stopped", error: "Send a new message instead.", onContinue: noop }),
    );
  });
});

describe("SlashMenu", () => {
  const base = { items: [row("/clear", { detail: "Clear the chat", hint: "[x]" }), row("/model", { badge: "alert" })], selected: 1 };
  test("rows, selection and ids", () => {
    expect(react(<SlashMenu {...base} id="m" onHover={noop} onDismiss={noop} />)).toEqual(svelte(S.SlashMenu, { ...base, id: "m", onHover: noop, onDismiss: noop }));
  });
  test("groups, multi, disabled and the back header", () => {
    const items = [row("a", { group: "Provider" }), row("b", { group: "Provider", multi: true, active: true }), row("c", { group: "Model", disabled: "No key" })];
    const header = { title: "Model", alias: "/model", onBack: noop };
    expect(react(<SlashMenu items={items} selected={0} header={header} onHover={noop} onDismiss={noop} />)).toEqual(svelte(S.SlashMenu, { items, selected: 0, header, onHover: noop, onDismiss: noop }));
  });
  test("footer text, hidden footer and empty", () => {
    expect(react(<SlashMenu {...base} footer="Pick one" onHover={noop} onDismiss={noop} />)).toEqual(svelte(S.SlashMenu, { ...base, footer: "Pick one", onHover: noop, onDismiss: noop }));
    expect(react(<SlashMenu {...base} footer={false} onHover={noop} onDismiss={noop} />)).toEqual(svelte(S.SlashMenu, { ...base, footer: false, onHover: noop, onDismiss: noop }));
    expect(react(<SlashMenu items={[]} selected={0} onHover={noop} onDismiss={noop} />)).toEqual(svelte(S.SlashMenu, { items: [], selected: 0, onHover: noop, onDismiss: noop }));
  });
});

describe("Composer (controlled)", () => {
  const cases: readonly (readonly [string, Record<string, unknown>])[] = [
    ["empty", { value: "" }],
    ["text", { value: "hello" }],
    ["running, empty (stop)", { value: "", sending: true }],
    ["running, text (queue)", { value: "next", sending: true }],
    ["busy send", { value: "x", sendAction: "stop", sendLabel: "Pausing reply", busy: true, busyText: "Stopping…" }],
    ["queued while running", { value: "", sending: true, queued: "do the thing\nthen another" }],
    ["queued idle", { value: "", queued: "later" }],
    ["open menu with rows", { value: "/", menuOpen: true, menuIndex: 1, menuItems: [row("/a"), row("/b")], menuId: "cm" }],
    ["open menu without rows", { value: "/", menuOpen: true, menuIndex: 0, menuId: "cm" }],
    ["highlights", { value: "hi @bob", highlights: [{ text: "hi ", mark: false }, { text: "@bob", mark: true }] }],
    ["described", { value: "", describedBy: "note", commandHint: true }],
    ["labels", { value: "", labels: { placeholder: "Ecrire", send: "Envoyer" } }],
  ];
  for (const [name, props] of cases) {
    test(name, () => {
      const sv = svelte(S.Composer, props);
      const rc = react(<Composer {...props} />);
      expect(rc).toEqual(sv);
    });
  }
});

describe("ApprovalCard", () => {
  const cases: readonly (readonly [string, Record<string, unknown>])[] = [
    ["plain", {}],
    ["hide", { onHide: noop }],
    ["dismiss decision", { onDismiss: noop }],
    ["sub-agent", { approval: { ...approval, subAgent: "researcher" } }],
    ["busy approve", { busy: "approve", busyText: "Starting the run…", onHide: noop }],
    ["busy deny", { busy: "deny" }],
    ["error", { error: "config changed" }],
    ["detail label", { labels: { detail: "The run is paused" } }],
    ["long parameters", { approval: longArgs }],
    ["long parameters expanded", { approval: longArgs, expanded: true }],
    ["no parameters", { approval: { ...approval, args: {} } }],
  ];
  for (const [name, extra] of cases) {
    test(name, () => {
      const props = { approval, onApprove: noop, onDeny: noop, ...extra };
      expect(react(<ApprovalCard {...props} />)).toEqual(svelte(S.ApprovalCard, props));
    });
  }
});

describe("ReceiptCard", () => {
  const receipt = {
    verdict: "tool-grounded",
    method: "heuristic",
    confidence: 0.8,
    toolsUsed: ["file-read", "web-search"],
    toolCallStats: { ok: 2, failed: 1 },
    terminatedBy: "final-answer",
    modelId: "test-model",
    configHash: "abc123",
    computedAt: Date.UTC(2026, 11, 2, 10, 0, 0),
  };
  const signed = { ...receipt, signature: { alg: "ed25519", publicKey: "{}", sig: "s" } };
  const full = {
    ...signed,
    verdict: "partially-grounded",
    verifierVerdict: "reject",
    toolsUsed: [],
    replayed: true,
    forkedFrom: "run-0",
    deliverables: [{ spec: "./a.md", produced: true }, { spec: "./b.md", produced: false }],
    interventions: [
      { actor: "exit-gate", authorityClass: "deterministic", evidence: "tool missing", whatChanged: "redirected", iter: 3 },
      { actor: "loop-guard" },
    ],
    effects: [
      { toolName: "file-write", argsJson: "{}", status: "recovered", effectId: "e1", iteration: 2 },
      { toolName: "send-mail", argsJson: "{}", status: "other" },
    ],
  };
  const cases: readonly (readonly [string, Record<string, unknown>])[] = [
    ["signed and valid", { receipt: signed, signature: "valid" }],
    ["signed and invalid", { receipt: signed, signature: "invalid" }],
    ["signed, not checked", { receipt: signed }],
    ["unsigned", { receipt }],
    ["unsigned, a caller's valid is ignored", { receipt, signature: "valid" }],
    ["one call", { receipt: { ...receipt, toolCallStats: { ok: 1, failed: 0 } } }],
    ["call counts reworded", { receipt, labels: { callsOk: "{n} gelungen", callsFailed: "calls failed" } }],
    ["redacted signed copy", { receipt: signed, signature: "invalid", redacted: true }],
    ["redacted unsigned copy", { receipt, redacted: true }],
    ["every section, reworded", { receipt: full, signature: "invalid", labels: { heading: "Quittung", copy: "Kopieren" } }],
    ["a verdict only", { receipt: { verdict: "ungrounded" } }],
    ["no receipt", { receipt: null }],
    ["no receipt, the host's reason", { receipt: undefined, noneReason: "This turn is paused on an approval." }],
    ["unreadable", { receipt: "nope" }],
  ];
  for (const [name, props] of cases) {
    test(name, () => {
      const rc = react(<ReceiptCard receipt={props.receipt} {...props} />);
      expect(rc).toEqual(svelte(S.ReceiptCard, props));
      expect(rc[0]).toContain("data-ra-receipt=");
    });
  }
});

describe("QuestionCard, QuestionReply, QuestionForm", () => {
  const q = (kind: string, schema: unknown = {}, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ runId: "r1", interactionId: "i1", prompt: "Proceed?", kind, schema, ...extra });
  const questions = [
    { id: "name", type: "text", prompt: "Your name" },
    { id: "color", type: "single-choice", prompt: "Colour", options: [{ value: "r", label: "Red" }, { value: "b", label: "Blue" }], allowOther: true },
    { id: "tags", type: "multi-choice", prompt: "Tags", options: [{ value: "a", label: "A", description: "first" }], required: false },
    { id: "n", type: "number", prompt: "Count" },
    { id: "ok", type: "boolean", prompt: "Sure?" },
  ];
  const cases: readonly (readonly [string, Record<string, unknown>])[] = [
    ["confirmation", { question: q("confirmation") }],
    ["choice", { question: q("choice", { options: ["a", "b"] }) }],
    ["free text", { question: q("text") }],
    ["form", { question: q("form", { fields: [{ name: "city", label: "City", type: "text", required: true }, { name: "n", type: "number" }, { name: "ok", type: "boolean" }] }) }],
    ["structured", { question: q("text", {}, { questions }) }],
    ["hide", { question: q("confirmation"), onHide: noop }],
    ["dismiss", { question: q("confirmation"), onDismiss: noop }],
    ["busy reply", { question: q("confirmation"), busy: "reply" }],
    ["busy dismiss", { question: q("confirmation"), busy: "dismiss" }],
    ["error", { question: q("confirmation"), error: "nope" }],
  ];
  for (const [name, extra] of cases) {
    test(`card: ${name}`, () => {
      const props = { onReply: noop, ...extra } as { question: never; onReply: () => void };
      expect(react(<QuestionCard {...props} />)).toEqual(svelte(S.QuestionCard, props));
    });
  }
  test("reply: kinds", () => {
    const rc = react(<QuestionReply kind="choice" schema={{ options: ["a"] }} onSend={noop} />);
    expect(rc.some((l) => l.includes("data-option=a"))).toBe(true);
    expect(rc).toEqual(svelte(S.QuestionReply, { kind: "choice", schema: { options: ["a"] }, onSend: noop }));
    expect(react(<QuestionReply kind="confirmation" schema={{}} onSend={noop} />)).toEqual(svelte(S.QuestionReply, { kind: "confirmation", schema: {}, onSend: noop }));
  });
  test("form: structured questions", () => {
    expect(react(<QuestionForm questions={questions as never} onSend={noop} />)).toEqual(svelte(S.QuestionForm, { questions, onSend: noop }));
  });
});

describe("ConfigSection and FieldRow and ListField", () => {
  test("collapsed, open, flat, hidden title", () => {
    for (const extra of [{ open: false }, { open: true, icon: "bolt" }, { open: true, flat: true }, { open: true, flat: true, hideTitle: true }]) {
      const rc = react(
        <ConfigSection id="tools" title="Tools" onToggle={noop} {...extra}>
          <p id="body">inside</p>
        </ConfigSection>,
      );
      expect(rc).toEqual(svelte(S.ConfigSection, { id: "tools", title: "Tools", onToggle: noop, ...extra, children: htmlSnippet('<p id="body">inside</p>') }));
    }
  });
  test("field row", () => {
    expect(react(<FieldRow label="Model" htmlFor="model" description="Which model runs." control={<input id="model" />} />)).toEqual(
      svelte(S.FieldRow, { label: "Model", for: "model", description: "Which model runs.", control: htmlSnippet('<input id="model" />') }),
    );
    expect(react(<FieldRow label="Status" description="x" />)).toEqual(svelte(S.FieldRow, { label: "Status", description: "x" }));
    expect(react(<FieldRow label="Wide" wide />)).toEqual(svelte(S.FieldRow, { label: "Wide", wide: true }));
  });
  test("list field: chips, rows, issues, suggestions", () => {
    const items = ["alpha", "beta"];
    const issues = [{ index: 1, message: "beta is invalid" }];
    expect(react(<ListField id="f" items={items} onAdd={noop} onRemove={noop} issues={issues} suggestions={["x", "y"]} />)).toEqual(
      svelte(S.ListField, { id: "f", items, onAdd: noop, onRemove: noop, issues, suggestions: ["x", "y"] }),
    );
    expect(react(<ListField id="f" items={items} variant="rows" onAdd={noop} onRemove={noop} />)).toEqual(svelte(S.ListField, { id: "f", items, variant: "rows", onAdd: noop, onRemove: noop }));
    expect(react(<ListField id="f" items={[]} onAdd={noop} onRemove={noop} />)).toEqual(svelte(S.ListField, { id: "f", items: [], onAdd: noop, onRemove: noop }));
  });
});

describe("ComposerNotice", () => {
  const noticeWith = (withAction: boolean): ReturnType<typeof createComposerNotice> => {
    const n = createComposerNotice({ newId: () => "n1", setTimer: () => 0, clearTimer: noop });
    n.show({ message: "Draft replaced", ...(withAction ? { action: { label: "Restore", onClick: noop } } : {}) });
    return n;
  };
  test("message, action and dismiss; message only; empty", () => {
    expect(react(<ComposerNotice notice={noticeWith(true)} dismissLabel="Close" />)).toEqual(svelte(S.ComposerNotice, { notice: noticeWith(true), dismissLabel: "Close" }));
    expect(react(<ComposerNotice notice={noticeWith(false)} />)).toEqual(svelte(S.ComposerNotice, { notice: noticeWith(false) }));
    expect(react(<ComposerNotice notice={createComposerNotice()} />)).toEqual(svelte(S.ComposerNotice, { notice: createComposerNotice() }));
  });
});

describe("Toaster", () => {
  const toasterWith = (): ReturnType<typeof createToastQueue> => {
    let n = 0;
    const t = createToastQueue({ newId: () => `t${(n += 1)}`, setTimer: () => 0, clearTimer: noop });
    t.success("Saved", "All good", { label: "Open", href: "/x" });
    t.error("Failed", "Try again");
    t.info("FYI");
    t.prompt({ title: "Approve?", buttons: [{ label: "Yes", variant: "primary", onClick: noop }, { label: "No", onClick: noop }] });
    return t;
  };
  test("stack with every kind, link and buttons", () => {
    expect(react(<Toaster toaster={toasterWith()} />)).toEqual(svelte(S.Toaster, { toaster: toasterWith() }));
  });
  test("no toaster renders an empty stack; side and bottom", () => {
    expect(react(<Toaster />)).toEqual(svelte(S.Toaster, {}));
    expect(react(<Toaster toaster={toasterWith()} side="left" bottom={60} dismissLabel="Close" />)).toEqual(svelte(S.Toaster, { toaster: toasterWith(), side: "left", bottom: 60, dismissLabel: "Close" }));
  });
});

describe("VirtualList", () => {
  test("a short list renders whole with set size and position", () => {
    const items = Array.from({ length: 4 }, (_, i) => ({ key: `k${i}`, label: `Row ${i}` }));
    const rc = react(<VirtualList items={items} label="Rows" item={(it) => <b>{it.label}</b>} />);
    expect(rc).toEqual(svelte(S.VirtualList, { items, label: "Rows", item: htmlSnippetOf((it: { label: string }) => `<b>${it.label}</b>`) }));
    expect(rc.filter((l) => l.includes("aria-setsize=4"))).toHaveLength(4);
    expect(rc.filter((l) => l.includes("aria-posinset=4"))).toHaveLength(1);
  });
});

describe("Context blocks", () => {
  test("gauge: reading, empty, fallback progress", () => {
    const events = [{ type: "ContextPressure", payload: { utilizationPct: 91, level: "critical", tokensUsed: 9100, tokensAvailable: 900 } }];
    expect(react(<ContextGauge events={events} />)).toEqual(svelte(S.ContextGauge, { events }));
    expect(react(<ContextGauge events={[]} />)).toEqual(svelte(S.ContextGauge, { events: [] }));
    const progress = [{ type: "ReasoningIterationProgress", payload: { iteration: 3, maxIterations: 10 } }];
    expect(react(<ContextGauge events={progress} />)).toEqual(svelte(S.ContextGauge, { events: progress }));
  });
  test("chart: bars, selection, legend off, empty", () => {
    const timeline = contextTimeline(calls, 4000);
    expect(react(<ContextChart timeline={timeline} selectedId={2} />)).toEqual(svelte(S.ContextChart, { timeline, selectedId: 2 }));
    expect(react(<ContextChart timeline={timeline} legend={false} />)).toEqual(svelte(S.ContextChart, { timeline, legend: false }));
    const empty = contextTimeline([]);
    expect(react(<ContextChart timeline={empty} />)).toEqual(svelte(S.ContextChart, { timeline: empty }));
  });
  test("attribution: estimated, recorded, ranked, empty", () => {
    const est = attributeContext(calls[0]!, 4000);
    expect(react(<ContextAttribution attribution={est} />)).toEqual(svelte(S.ContextAttribution, { attribution: est }));
    expect(react(<ContextAttribution attribution={est} ranked />)).toEqual(svelte(S.ContextAttribution, { attribution: est, ranked: true }));
    const rec = attributeContext({ ...calls[0]!, recordedSections: [{ id: "system", tokens: 10 }] });
    expect(react(<ContextAttribution attribution={rec} />)).toEqual(svelte(S.ContextAttribution, { attribution: rec }));
    const none = attributeContext(call(9));
    expect(react(<ContextAttribution attribution={none} />)).toEqual(svelte(S.ContextAttribution, { attribution: none }));
  });
  test("findings: list, limit disclosure, none", () => {
    const findings = contextFindings([call(1, { systemPrompt: text(900) })], 1000);
    expect(findings.length).toBeGreaterThan(0);
    expect(react(<ContextFindings findings={findings} onInspect={noop} />)).toEqual(svelte(S.ContextFindings, { findings, onInspect: noop }));
    const many = Array.from({ length: 7 }, (_, i) => ({ ...findings[0]!, id: `f${i}` }));
    expect(react(<ContextFindings findings={many} limit={2} />)).toEqual(svelte(S.ContextFindings, { findings: many, limit: 2 }));
    expect(react(<ContextFindings findings={[]} />)).toEqual(svelte(S.ContextFindings, { findings: [] }));
  });
});

describe("Markdown (server render)", () => {
  test("the raw text stands in for the first paint, never unsanitised HTML", () => {
    const src = "# Title\n\n<img src=x onerror=alert(1)> **bold**";
    expect(react(<Markdown markdown={src} />)).toEqual(svelte(SMarkdown, { markdown: src }));
    expect(react(<Markdown markdown={src} showCopy />)).toEqual(svelte(SMarkdown, { markdown: src, showCopy: true }));
    expect(react(<Markdown markdown="  " />)).toEqual(svelte(SMarkdown, { markdown: "  " }));
  });
});
