/** Rendered-block pins for the Vue components: SSR under bun, no DOM. Rules live in the ui-core tests. */
import { describe, expect, test } from "bun:test";
import { h } from "vue";
import { attributeContext, contextFindings, contextTimeline, createComposer, type ContextCall, type SlashCommand, type SlashMenuItem } from "@reactive-agents/ui-core";
import * as components from "../src/components/index.js";
import { actionsOf, renderToHtml } from "./render.js";

const {
  ApprovalCard,
  ApprovalParams,
  Composer,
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
  RaIcon,
  RaStatus,
  SlashMenu,
  Toaster,
  Tooltip,
  VirtualList,
  CONTEXT_SERIES_VAR,
  DEFAULT_COMPOSER_LABELS,
  createToaster,
} = components;

const noop = (): void => {};

describe("the /components subpath", () => {
  test("exports every block the Svelte binding does", () => {
    const names = ["ContinueStopped", "ControlButton", "RaButton", "RaIcon", "RaStatus", "Tooltip", "vTooltip", "VirtualList", "Toaster", "createToaster", "Composer", "SlashMenu", "ApprovalCard", "ApprovalParams", "QuestionCard", "QuestionReply", "QuestionForm", "ConfigSection", "FieldRow", "ListField", "ContextGauge", "ContextChart", "ContextAttribution", "ContextFindings", "DEFAULT_COMPOSER_LABELS", "DEFAULT_APPROVAL_LABELS", "DEFAULT_QUESTION_LABELS", "DEFAULT_LIST_FIELD_LABELS", "DEFAULT_CONTEXT_LABELS", "CONTEXT_SERIES_VAR", "contextSeriesColor", "fillLabel", "RA_DEFAULT_ICONS", "iconMarkup"];
    for (const n of names) expect(n in components).toBe(true);
  });
});

describe("RaIcon and RaStatus", () => {
  test("a known icon is aria-hidden inline SVG; an unknown id renders nothing; the registry wins over the built-ins", async () => {
    const known = await renderToHtml(RaIcon, { name: "check" });
    expect(known).toContain('aria-hidden="true"');
    expect(known).toContain('data-ra-icon="check"');
    expect(await renderToHtml(RaIcon, { name: "no-such-icon" })).toBe("");
    expect(await renderToHtml(RaIcon, { name: "check", icons: { check: '<path d="M1 1"/>' } })).toContain('d="M1 1"');
  });
  test("status says the state in words, not colour alone", async () => {
    const html = await renderToHtml(RaStatus, { tone: "running", label: "Running" });
    expect(html).toContain('data-tone="running"');
    expect(html).toContain("Running");
  });
});

describe("ControlButton", () => {
  const ctl = (props: Record<string, unknown>): Promise<string> => renderToHtml(ControlButton, { kind: "stop", ...props });
  test("idle: the control's name, its icon, not busy", async () => {
    const html = await ctl({});
    expect(html).toContain("Stop");
    expect(html).toContain('data-ra-control="stop"');
    expect(html).toContain('aria-busy="false"');
    expect(html).not.toContain("data-pending");
  });
  test("pending: says it is in progress at once and refuses a repeat click; Terminate stays available", async () => {
    const stopping = await ctl({ pending: "stop" });
    expect(stopping).toContain("Stopping…");
    expect(stopping).toContain("disabled");
    expect(stopping).toContain('data-pending="true"');
    // Pause is off while any control is pending; Stop stays live while only a Pause is pending (the escalation).
    expect(await ctl({ kind: "pause", pending: "stop" })).toContain("disabled");
    expect(await ctl({ kind: "stop", pending: "pause" })).not.toContain("disabled");
    expect(await ctl({ kind: "terminate", pending: "stop" })).not.toContain("disabled");
  });
  test("iconOnly hides the idle text but not the pending text; the escalation slot shows only while pending", async () => {
    expect(await ctl({ iconOnly: true, "aria-label": "Stop run" })).not.toContain(">Stop<");
    expect(await ctl({ iconOnly: true, pending: "stop" })).toContain("Stopping…");
    const slots = { escalation: () => h("button", "Terminate now") };
    expect(await renderToHtml(ControlButton, { kind: "stop", pending: "stop" }, slots)).toContain("Terminate now");
    expect(await renderToHtml(ControlButton, { kind: "stop" }, slots)).not.toContain("Terminate now");
  });
});

describe("ContinueStopped offers the flow that fits why the run stopped", () => {
  const card = (kind: string, props: Record<string, unknown> = {}): Promise<string> =>
    renderToHtml(ContinueStopped, { kind, stop: { kind, reason: "x", toolsDone: [], unfinished: [], iteration: 3 }, ...props });
  test("paused: Resume only; stopped: Continue and Retry", async () => {
    expect(actionsOf(await card("user-paused", { onRetry: noop }))).toEqual(["resume"]);
    expect(actionsOf(await card("user-stopped", { onRetry: noop }))).toEqual(["continue", "retry"]);
  });
  test("budget: Retry then Adjust, and the iteration field is hidden until Adjust opens; a host that cannot retry leads with the same-run action", async () => {
    const html = await card("budget", { onRetry: noop });
    expect(actionsOf(html)).toEqual(["retry", "adjust"]);
    expect(html).not.toContain("More iterations");
    expect(actionsOf(await card("budget"))).toEqual(["continue", "adjust"]);
  });
  test("busy swaps the buttons for the status line; an error shows as an alert", async () => {
    const busy = await card("user-stopped", { busy: true });
    expect(actionsOf(busy)).toEqual([]);
    expect(busy).toContain("Continuing the run…");
    const err = await card("user-stopped", { error: "Send a new message instead." });
    expect(err).toContain('role="alert"');
    expect(err).toContain("Send a new message instead.");
  });
  test("'Left to do' lists the rows with trailing periods stripped, capped with 'and N more'", async () => {
    const unfinished = ["Check pager settings (on-call).", "Retrieve the rota.", "Draft the summary", "Send it.", "File the ticket.", "Archive.", "Close out."];
    const html = await card("user-stopped", { stop: { kind: "user-stopped", reason: "user", toolsDone: [], unfinished, iteration: 3 } });
    expect(html).toContain("<li>Check pager settings (on-call)</li>");
    expect(html).toContain("and 2 more");
  });
  test("the header and actions slots replace the chip row and the button row", async () => {
    const html = await renderToHtml(ContinueStopped, { kind: "user-stopped", stop: { kind: "user-stopped", reason: "x", toolsDone: [], unfinished: [], iteration: 1 } }, { header: () => h("b", "MY HEADER"), actions: () => h("i", "MY ACTIONS") });
    expect(html).toContain("MY HEADER");
    expect(html).toContain("MY ACTIONS");
    expect(actionsOf(html)).toEqual([]);
  });
});

describe("ApprovalCard", () => {
  const approval = { runId: "r1", gateId: "g1", toolName: "file-write", args: { path: "/w/a.txt", content: "hello" } };
  const draw = (props: Record<string, unknown> = {}): Promise<string> => renderToHtml(ApprovalCard, { approval, ...props });
  test("names the tool, shows one row per parameter, and the buttons that fit", async () => {
    const html = await draw({ onHide: noop });
    expect(html).toContain("Waiting on you");
    expect(html).toContain("The agent wants to run");
    expect(html).toMatch(/<dt[^>]*>path<\/dt>/);
    expect(actionsOf(html)).toEqual(["approve", "deny", "hide"]);
    expect(html).toContain('data-ra-tool="file-write"');
    expect(html).toContain('data-gate-id="g1"');
  });
  test("hide and dismiss are different buttons; dismiss wins; neither draws none", async () => {
    expect(actionsOf(await draw({ onHide: noop }))).toEqual(["approve", "deny", "hide"]);
    expect(actionsOf(await draw({ onDismiss: noop }))).toEqual(["approve", "deny", "dismiss"]);
    expect(actionsOf(await draw({ onHide: noop, onDismiss: noop }))).toEqual(["approve", "deny", "dismiss"]);
    expect(actionsOf(await draw())).toEqual(["approve", "deny"]);
  });
  test("the detail sentence is separated from the tool name by a space; a sub-agent is named", async () => {
    const detail = await draw({ labels: { detail: "The run is paused" } });
    expect(detail).toContain("</span>. The run is paused");
    const sub = await draw({ approval: { ...approval, subAgent: "researcher" } });
    expect(sub).toContain('data-testid="approval-sub-agent"');
    expect(sub).not.toContain("The agent wants to run");
  });
  test("busy swaps the buttons for the status line in the host's words; an error is an alert", async () => {
    const busy = await draw({ busy: "approve", busyText: "Starting the run…", onHide: noop });
    expect(actionsOf(busy)).toEqual([]);
    expect(busy).toContain("Starting the run…");
    expect(busy).toContain('data-mode="busy"');
    expect(await draw({ busy: "deny" })).toContain("Sending the denial…");
    expect(await draw({ busy: "dismiss" })).toContain("Dismissing…");
    expect(await draw({ error: "config changed" })).toContain('role="alert"');
  });
  test("long parameters get a toggle between the rows and the full text, never both", async () => {
    const long = { ...approval, args: { content: "line one\nline two" } };
    const rows = await renderToHtml(ApprovalCard, { approval: long });
    expect(rows).toContain('data-testid="approval-params"');
    expect(rows).toContain('data-testid="approval-params-toggle"');
    expect(rows).not.toContain("approval-params-full");
    const full = await renderToHtml(ApprovalCard, { approval: long, expanded: true });
    expect(full).toContain("approval-params-full");
    expect(full).not.toContain('data-testid="approval-params"');
    expect(full).toContain("Show summary");
  });
  test("a mask redacts parameter text", async () => {
    const html = await renderToHtml(ApprovalParams, { args: { token: "sk-secret" }, mask: (s: string) => s.replace("sk-secret", "[redacted]") });
    expect(html).toContain("[redacted]");
    expect(html).not.toContain("sk-secret");
  });
  test("the parameters and header slots replace those parts", async () => {
    const html = await renderToHtml(ApprovalCard, { approval }, { parameters: () => h("div", "MY PARAMS"), header: () => h("p", "MY HEAD") });
    expect(html).toContain("MY PARAMS");
    expect(html).toContain("MY HEAD");
    expect(html).not.toContain("Waiting on you");
  });
});

describe("QuestionCard, QuestionReply, QuestionForm", () => {
  const question = { runId: "r1", interactionId: "i1", prompt: "Which one?", kind: "text", schema: undefined };
  test("free text: a box and Send; Dismiss only when a listener is attached", async () => {
    const html = await renderToHtml(QuestionCard, { question });
    expect(html).toContain("Which one?");
    expect(html).toContain('data-control="text"');
    expect(html).toContain("Send answer");
    expect(actionsOf(html)).toEqual([]);
    expect(actionsOf(await renderToHtml(QuestionCard, { question, onHide: noop }))).toEqual(["hide"]);
    expect(actionsOf(await renderToHtml(QuestionCard, { question, onDismiss: noop }))).toEqual(["dismiss"]);
  });
  test("confirmation and choice kinds draw their buttons", async () => {
    const yn = await renderToHtml(QuestionReply, { kind: "confirmation", schema: undefined });
    expect(actionsOf(yn)).toEqual(["yes", "no"]);
    const choice = await renderToHtml(QuestionReply, { kind: "choice", schema: { options: ["a", "b"] } });
    expect(actionsOf(choice)).toEqual(["option", "option"]);
  });
  test("busy replaces the controls with a status line", async () => {
    const html = await renderToHtml(QuestionCard, { question, busy: "reply" });
    expect(html).toContain("Sending your answer…");
    expect(html).not.toContain("data-ra-question-reply");
  });
  test("a structured ask renders the typed form with required marks and optional suffix", async () => {
    const questions = [
      { id: "color", type: "single-choice", prompt: "Colour?", options: [{ value: "r", label: "Red" }] },
      { id: "note", type: "text", prompt: "Note", required: false },
    ];
    const html = await renderToHtml(QuestionForm, { questions });
    expect(html).toContain('data-testid="structured-question-form"');
    expect(html).toContain("Colour?");
    expect(html).toContain("Note (optional)");
    expect(html).toContain("Send answers");
    const viaReply = await renderToHtml(QuestionReply, { kind: "text", schema: undefined, questions });
    expect(viaReply).toContain('data-control="structured"');
  });
});

describe("ConfigSection, FieldRow, ListField", () => {
  test("collapsible: header button with aria-expanded; the body renders only while open; ids follow the prefix", async () => {
    const closed = await renderToHtml(ConfigSection, { id: "tools", open: false, title: "Tools", icon: "bolt" }, { default: () => h("p", "BODY") });
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain("BODY");
    expect(closed).not.toContain("aria-controls");
    const open = await renderToHtml(ConfigSection, { id: "tools", open: true, title: "Tools" }, { default: () => h("p", "BODY") });
    expect(open).toContain("BODY");
    expect(open).toContain('aria-controls="ra-config-panel-tools"');
    expect(open).toContain('id="ra-config-section-tools"');
    expect(open).toContain('role="region"');
  });
  test("flat: an always-open panel with a heading (screen-reader only on hideTitle)", async () => {
    const flat = await renderToHtml(ConfigSection, { id: "a", open: false, title: "Alpha", flat: true }, { default: () => h("p", "BODY") });
    expect(flat).toContain("BODY");
    expect(flat).toContain('data-flat="true"');
    expect(flat).toContain("<h3");
    expect(await renderToHtml(ConfigSection, { id: "a", open: false, title: "Alpha", flat: true, hideTitle: true })).toContain("ra-sr-only");
  });
  test("a row's label targets the control and the help text id is for-hint", async () => {
    const html = await renderToHtml(FieldRow, { label: "Model", for: "m", description: "Which model" }, { control: () => h("select", { id: "m" }) });
    expect(html).toContain('<label class="ra-row-label" for="m">Model</label>');
    expect(html).toContain('id="m-hint"');
    expect(await renderToHtml(FieldRow, { label: "Plain" })).toContain('<span class="ra-row-label">Plain</span>');
  });
  test("a list shows each entry with a named remove button, problems as alerts, and a datalist for suggestions", async () => {
    const html = await renderToHtml(ListField, { id: "tools", items: ["a", "b"], onAdd: noop, issues: [{ index: 1, message: "b is already listed." }], suggestions: ["x"] });
    expect(html).toContain('aria-label="Remove a"');
    expect(html).toContain('aria-label="Remove b"');
    expect(html).toContain("b is already listed.");
    expect(html).toContain('role="alert"');
    expect(html).toContain('<datalist id="tools-suggest">');
    expect(html).toContain('list="tools-suggest"');
    expect(actionsOf(html)).toEqual(["remove", "remove", "add"]);
  });
});

describe("Composer and SlashMenu", () => {
  const COMMANDS: readonly SlashCommand[] = [
    { name: "clear", summary: "Clear the chat", icon: "x" },
    { name: "model", summary: "Switch model", arg: "[model]", picker: "model" },
  ];
  const row = (key: string, extra: Partial<SlashMenuItem> = {}): SlashMenuItem => ({ key, icon: "bolt", label: key, run: noop, ...extra });
  const sendTag = (html: string): string => html.match(/<button[^>]*data-ra-send[^>]*>/)?.[0] ?? "";

  test("controlled: send is disabled until there is text; running with text queues; running with none stops", async () => {
    expect(sendTag(await renderToHtml(Composer, { modelValue: "" }))).toContain("disabled");
    expect(sendTag(await renderToHtml(Composer, { modelValue: "hi" }))).not.toContain("disabled");
    expect(sendTag(await renderToHtml(Composer, { modelValue: "hi", sending: true }))).toContain('data-action="queue"');
    expect(sendTag(await renderToHtml(Composer, { modelValue: "", sending: true }))).toContain('data-action="stop"');
  });
  test("labels reword every string; the queued strip shows the preview and what it waits for", async () => {
    const html = await renderToHtml(Composer, { modelValue: "", labels: { placeholder: "Dis quelque chose" }, queued: "later please", sending: true });
    expect(html).toContain('placeholder="Reply in progress. Type to queue your next message"');
    expect(html).toContain("data-ra-queued");
    expect(html).toContain("later please");
    expect(html).toContain(DEFAULT_COMPOSER_LABELS.queuedWaiting);
    expect(await renderToHtml(Composer, { modelValue: "", labels: { placeholder: "Dis quelque chose" } })).toContain('placeholder="Dis quelque chose"');
  });
  test("drop-in: a ui-core controller supplies the text, the queue and the menu", async () => {
    const composer = createComposer({ commands: COMMANDS, onSend: noop });
    composer.setText("/mo", 3);
    const html = await renderToHtml(Composer, { composer });
    expect(html).toContain("/mo");
    expect(html).toContain('role="listbox"');
    expect(html).toContain("/model");
    expect(html).toMatch(/aria-activedescendant="[^"]+-opt-0"/);
  });
  test("slots land in the box: highlight layer, attachments, hint override", async () => {
    const html = await renderToHtml(
      Composer,
      { modelValue: "see @file", highlights: [{ text: "see ", mark: false }, { text: "@file", mark: true }] },
      { attachments: () => h("div", "CHIPS"), hint: () => h("span", "MY HINT") },
    );
    expect(html).toContain("<mark>@file</mark>");
    expect(html).toContain("data-ra-composer-highlights");
    expect(html).toContain("CHIPS");
    expect(html).toContain("MY HINT");
    expect(html).not.toContain("Shift Enter");
  });
  test("SlashMenu: a listbox of options, the selection marked, groups, a Back row and an empty slot", async () => {
    const base = { items: [row("/clear", { detail: "Clear the chat", hint: "[x]", group: "Chat" }), row("/model", { disabled: "no key" })], selected: 1, id: "m" };
    const html = await renderToHtml(SlashMenu, base);
    expect(html).toContain('role="listbox"');
    expect(html).toContain('id="m-opt-1"');
    expect(html).toMatch(/id="m-opt-1"[^>]*aria-selected="true"/);
    expect(html).toContain('data-disabled="true"');
    expect(html).toContain(">Chat<");
    const back = await renderToHtml(SlashMenu, { ...base, header: { title: "Model", alias: "/model", onBack: noop } });
    expect(back).toContain('aria-label="Back to all commands"');
    expect(await renderToHtml(SlashMenu, { items: [], selected: 0 }, { empty: () => h("span", "NOTHING") })).toContain("NOTHING");
  });
});

describe("Tooltip, VirtualList, Toaster", () => {
  test("Tooltip wraps its content in the trigger span", async () => {
    const html = await renderToHtml(Tooltip, { text: "Hello" }, { default: () => h("button", "x") });
    expect(html).toContain("data-ra-tooltip-trigger");
    expect(html).toContain("<button>x</button>");
  });
  test("VirtualList renders a short list whole, as a list with set size and position", async () => {
    const items = Array.from({ length: 5 }, (_, i) => ({ key: `k${i}`, n: i }));
    const html = await renderToHtml(VirtualList, { items, label: "Rows" }, { item: (p: unknown) => h("span", `row-${typeof p === "object" && p !== null && "index" in p ? String(p.index) : "?"}`) });
    expect(html).toContain('role="list"');
    expect(html).toContain('aria-label="Rows"');
    expect(html.match(/role="listitem"/g)?.length).toBe(5);
    expect(html).toContain('aria-setsize="5"');
    expect(html).toContain('aria-posinset="3"');
    expect(html).toContain("row-4");
  });
  test("VirtualList mounts only a window of a long list but announces the full count", async () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ key: `k${i}` }));
    const html = await renderToHtml(VirtualList, { items, label: "Rows" }, { item: () => h("span", "r") });
    const shown = html.match(/role="listitem"/g)?.length ?? 0;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(100);
    expect(html).toContain('aria-setsize="500"');
  });
  test("Toaster draws the stack with roles by kind, and nothing without a toaster", async () => {
    const toaster = createToaster();
    toaster.error("Failed", "boom");
    toaster.success("Saved");
    const html = await renderToHtml(Toaster, { toaster });
    expect(html).toContain('role="alert"');
    expect(html).toContain('role="status"');
    expect(html).toContain('data-kind="error"');
    expect(html).toContain("boom");
    expect(html).toContain('aria-label="Dismiss"');
    expect(await renderToHtml(Toaster, {})).not.toContain("data-ra-toast=");
  });
});

describe("context blocks", () => {
  const text = (tokens: number): string => "x".repeat(tokens * 4);
  const call = (id: number, fields: Partial<ContextCall> = {}): ContextCall => ({ id, position: id, iteration: id, lane: "main", ...fields });
  const calls = [
    call(1, { systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], tokensIn: 3100 }),
    call(2, { systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], tokensIn: 3300 }),
  ];

  test("gauge: percent, meter value and tone from a ContextPressure event; empty and fallback states say so", async () => {
    const html = await renderToHtml(ContextGauge, { events: [{ type: "ContextPressure", payload: { utilizationPct: 91, level: "critical", tokensUsed: 9100, tokensAvailable: 900 } }] });
    expect(html).toContain("91%");
    expect(html).toContain('aria-valuenow="91"');
    expect(html).toContain('data-tone="bad"');
    expect(html).toContain("9,100 tokens");
    expect(html).toContain("900 available");
    expect(await renderToHtml(ContextGauge, { events: [] })).toContain("No context pressure reported yet");
    const progress = await renderToHtml(ContextGauge, { events: [{ type: "ReasoningIterationProgress", payload: { iteration: 3, maxIterations: 10 } }] });
    expect(progress).toContain("Iteration 3 of 10");
  });
  test("chart: a keyboard-reachable bar per call named by iteration, tokens and largest section; not colour alone", async () => {
    const timeline = contextTimeline(calls, 4000);
    const html = await renderToHtml(ContextChart, { timeline, selectedId: 2 });
    expect(html.match(/data-ra-bar/g)?.length).toBe(2);
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Iteration 2: 3.3k tokens, largest tool results"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("<title>Tool results: 3.0k tokens</title>");
    expect(html).toContain("data-ra-chart-legend");
    expect(html).toContain("Context size for 2 model calls against a 4.0k token window. Peak 3.3k tokens at iteration 2.");
    expect(html).toContain(`fill="var(${CONTEXT_SERIES_VAR.toolResults})"`);
    expect(html).toContain("dashed line: 4.0k token window");
    expect(await renderToHtml(ContextChart, { timeline, legend: false })).not.toContain("data-ra-chart-legend");
    const empty = await renderToHtml(ContextChart, { timeline: contextTimeline([]) });
    expect(empty).not.toContain("data-ra-bar");
    expect(empty).not.toContain("NaN");
  });
  test("attribution: a donut with a text alternative, a row per section and a table fallback", async () => {
    const html = await renderToHtml(ContextAttribution, { attribution: attributeContext(calls[0]!, 4000) });
    expect(html).toContain('role="img"');
    expect(html).toContain("<circle");
    expect(html).toContain("<table>");
    expect(html).toContain("Show as a table");
    expect(html).toContain("data-ra-basis");
    expect(html).toContain('data-section="toolResults"');
  });
  test("findings: severity as a word, only the worst `limit` shown with a disclosure, action only with a listener", async () => {
    const findings = contextFindings([call(1, { systemPrompt: text(900) })], 1000);
    expect(findings.length).toBeGreaterThan(0);
    const html = await renderToHtml(ContextFindings, { findings });
    expect(html).toContain("data-ra-context-findings");
    expect(html).toMatch(/Critical|Warning|Note/);
    expect(html).not.toContain("Inspect call");
    expect(await renderToHtml(ContextFindings, { findings, onInspect: noop })).toContain("Inspect call");
    expect(await renderToHtml(ContextFindings, { findings: [] })).toBe("");
  });
});
