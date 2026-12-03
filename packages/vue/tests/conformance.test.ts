/**
 * Conformance: for the same input, each Vue block renders the same structure, hooks and aria as
 * the Svelte block (`packages/svelte/src/components`). Both are server-rendered, parsed to a
 * detached DOM and reduced to a signature: per element, its tag, every attribute that carries
 * meaning (`data-*`, `role`, `aria-*`, `type`, `disabled`, ...) and its own text. Only what a host
 * styles or a test queries is compared; the things that legitimately differ between the two
 * toolchains are dropped and listed in `IGNORED`.
 *
 * The Svelte side is test-only here (the Vue package has no Svelte dependency at runtime): the
 * `.svelte` sources are compiled by the loader the Svelte package's own tests use.
 */
import { describe, expect, test } from "bun:test";
import { createRawSnippet, type Component as SvelteComponent } from "svelte";
import { h, type Component as VueComponent, type VNode } from "vue";
import { attributeContext, contextFindings, contextTimeline, createComposer, createComposerNotice, type ContextCall } from "@reactive-agents/ui-core";
import * as vueBlocks from "../src/components/index.js";
import { htmlSnippet, registerSvelteLoader, renderToHtml as renderSvelte } from "../../svelte/tests/render.js";
import { parseHtml } from "./purify-env.js";
import { renderToHtml as renderVue } from "./render.js";

const isSvelteComponent = (v: unknown): v is SvelteComponent<Record<string, unknown>> => typeof v === "function";
const isVueComponent = (v: unknown): v is VueComponent => typeof v === "function" || (typeof v === "object" && v !== null);

registerSvelteLoader();
const svelteBlocks = await import("../../svelte/src/components/index.js");

/**
 * Attributes that differ by toolchain, not by meaning: `class` (scoped class names: the Svelte
 * block hashes them, the Vue block prefixes them with `ra-`), `style`, generated ids and the
 * attributes that point at them (`id`, `for`, `list`, `aria-controls`, `aria-describedby`,
 * `aria-activedescendant`, `aria-labelledby`), and the textarea `value` mirror.
 */
const IGNORED = new Set(["class", "style", "id", "for", "list", "aria-controls", "aria-describedby", "aria-activedescendant", "aria-labelledby"]);

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

function signature(html: string): string[] {
  const root = parseHtml(html);
  const lines: string[] = [];
  const walk = (el: Element, depth: number): void => {
    const attrs = Array.from(el.attributes)
      .filter((a) => !IGNORED.has(a.name))
      // A bare hook (`data-ra-button`) is written `=""` by Vue and `="true"` by Svelte: the same presence flag.
      .map((a) => `${a.name}=${JSON.stringify(a.name.startsWith("data-ra-") && a.value === "" ? "true" : a.value)}`)
      .sort();
    const own = norm(
      Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent ?? "")
        .join(" "),
    );
    lines.push(`${"  ".repeat(depth)}<${el.tagName.toLowerCase()}${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}>${own === "" ? "" : ` ${own}`}`);
    for (const child of Array.from(el.children)) walk(child, depth + 1);
  };
  for (const child of Array.from(root.children)) walk(child, 0);
  return lines;
}

const noop = (): void => {};
type Props = Record<string, unknown>;

interface Case {
  readonly name: string;
  /** The block's export name (the same in both packages). */
  readonly block: string;
  /** Props both sides take verbatim. */
  readonly props: Props;
  /** Props that differ in name (Svelte only / Vue only). */
  readonly svelte?: Props;
  readonly vue?: Props;
  /** The same content as a Svelte snippet prop and as a Vue slot. */
  readonly slots?: { readonly svelte: Props; readonly vue: Record<string, (p: never) => VNode | VNode[]> };
}

const bodySlot = {
  svelte: { children: htmlSnippet("<p>BODY</p>") },
  vue: { default: () => h("p", "BODY") },
};
const itemSlot = {
  svelte: { item: createRawSnippet((item: () => { key: string }, index: () => number) => ({ render: () => `<span>${item().key}-${index()}</span>` })) },
  vue: { item: (p: { item: { key: string }; index: number }) => h("span", `${p.item.key}-${p.index}`) },
};

const text = (tokens: number): string => "x".repeat(tokens * 4);
const call = (id: number, fields: Partial<ContextCall> = {}): ContextCall => ({ id, position: id, iteration: id, lane: "main", ...fields });
const calls = [
  call(1, { systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], tokensIn: 3100 }),
  call(2, { systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], tokensIn: 3300 }),
];
const stop = (kind: string): Props => ({ kind, stop: { kind, reason: "x", toolsDone: ["a-tool"], unfinished: ["step one.", "step two"], iteration: 3 } });
const approval = { runId: "r1", gateId: "g1", toolName: "file-write", args: { path: "/w/a.txt", content: "line one\nline two" } };
const question = { runId: "r1", interactionId: "i1", prompt: "Which one?", kind: "choice", schema: { options: ["a", "b"] } };
const sq = [
  { id: "color", type: "single-choice", prompt: "Colour?", options: [{ value: "r", label: "Red" }], allowOther: true },
  { id: "tags", type: "multi-choice", prompt: "Tags", options: [{ value: "x", label: "X", description: "the x" }] },
  { id: "n", type: "number", prompt: "How many" },
  { id: "ok", type: "boolean", prompt: "Sure?", required: false },
];
const toast = (): ReturnType<typeof svelteBlocks.createToaster> => {
  const t = svelteBlocks.createToaster();
  t.error("Failed", "boom");
  t.success("Saved");
  return t;
};
const slash = [
  { key: "/clear", icon: "x", label: "/clear", detail: "Clear the chat", hint: "[x]", group: "Chat", run: noop },
  { key: "/model", icon: "bolt", label: "/model", badge: "check", disabled: "no key", run: noop },
];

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
const signedReceipt = { ...receipt, signature: { alg: "ed25519", publicKey: "{}", sig: "s" } };
const fullReceipt = {
  ...signedReceipt,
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

const composerNotice = (withAction: boolean): ReturnType<typeof createComposerNotice> => {
  const n = createComposerNotice({ newId: () => "n1", setTimer: () => 0, clearTimer: noop });
  n.show({ message: "Draft replaced", ...(withAction ? { action: { label: "Restore", onClick: noop } } : {}) });
  return n;
};

const CASES: readonly Case[] = [
  { name: "ComposerNotice with action", block: "ComposerNotice", props: { notice: composerNotice(true), dismissLabel: "Close" } },
  { name: "ComposerNotice message only", block: "ComposerNotice", props: { notice: composerNotice(false) } },
  { name: "ComposerNotice empty", block: "ComposerNotice", props: { notice: createComposerNotice() } },
  { name: "ControlButton idle", block: "ControlButton", props: { kind: "pause" } },
  { name: "ControlButton pending", block: "ControlButton", props: { kind: "stop", pending: "stop" } },
  { name: "ControlButton icon only", block: "ControlButton", props: { kind: "terminate", iconOnly: true, "aria-label": "Terminate" } },
  { name: "ContinueStopped paused", block: "ContinueStopped", props: stop("user-paused"), svelte: { onContinue: noop, onRetry: noop }, vue: { onContinue: noop, onRetry: noop } },
  { name: "ContinueStopped budget", block: "ContinueStopped", props: stop("budget"), svelte: { onContinue: noop, onRetry: noop }, vue: { onContinue: noop, onRetry: noop } },
  { name: "ContinueStopped busy", block: "ContinueStopped", props: { ...stop("user-stopped"), busy: true }, svelte: { onContinue: noop }, vue: { onContinue: noop } },
  { name: "ContinueStopped error", block: "ContinueStopped", props: { ...stop("error"), error: "Refused." }, svelte: { onContinue: noop }, vue: { onContinue: noop } },
  { name: "ApprovalCard", block: "ApprovalCard", props: { approval, onApprove: noop, onDeny: noop, onHide: noop } },
  { name: "ApprovalCard expanded with sub-agent", block: "ApprovalCard", props: { approval: { ...approval, subAgent: "researcher" }, expanded: true, onApprove: noop, onDeny: noop, onDismiss: noop } },
  { name: "ApprovalCard busy and error", block: "ApprovalCard", props: { approval, busy: "deny", error: "changed", onApprove: noop, onDeny: noop } },
  { name: "QuestionCard choice", block: "QuestionCard", props: { question, onHide: noop }, svelte: { onReply: noop }, vue: { onReply: noop } },
  { name: "QuestionCard text with note", block: "QuestionCard", props: { question: { ...question, kind: "text", schema: undefined } }, svelte: { onReply: noop }, vue: { onReply: noop } },
  { name: "QuestionCard busy", block: "QuestionCard", props: { question, busy: "dismiss" }, svelte: { onReply: noop }, vue: { onReply: noop } },
  { name: "QuestionCard form", block: "QuestionCard", props: { question: { ...question, kind: "form", schema: { fields: [{ name: "email", type: "string", required: true }, { name: "ok", type: "boolean" }] } } }, svelte: { onReply: noop }, vue: { onReply: noop } },
  { name: "QuestionForm", block: "QuestionForm", props: { questions: sq }, svelte: { onSend: noop }, vue: {} },
  { name: "ConfigSection open", block: "ConfigSection", props: { id: "tools", open: true, title: "Tools", icon: "bolt" }, svelte: { onToggle: noop }, slots: bodySlot },
  { name: "ConfigSection closed", block: "ConfigSection", props: { id: "tools", open: false, title: "Tools" }, svelte: { onToggle: noop }, slots: bodySlot },
  { name: "ConfigSection flat", block: "ConfigSection", props: { id: "tools", open: false, title: "Tools", flat: true, hideTitle: true }, svelte: { onToggle: noop }, slots: bodySlot },
  { name: "FieldRow", block: "FieldRow", props: { label: "Model", for: "m", description: "Which model", wide: true } },
  { name: "ListField chips", block: "ListField", props: { id: "t", items: ["a", "b"], onAdd: noop, suggestions: ["x"], issues: [{ index: 1, message: "dup" }] }, svelte: { onRemove: noop } },
  { name: "ListField rows", block: "ListField", props: { id: "t", items: ["a"], onAdd: noop, variant: "rows" }, svelte: { onRemove: noop } },
  { name: "SlashMenu", block: "SlashMenu", props: { items: slash, selected: 1, id: "m" }, svelte: { onHover: noop, onDismiss: noop } },
  { name: "SlashMenu in a panel", block: "SlashMenu", props: { items: slash, selected: 0, id: "m", header: { title: "Model", alias: "/model", onBack: noop } }, svelte: { onHover: noop, onDismiss: noop } },
  { name: "Composer idle", block: "Composer", props: {}, svelte: { value: "" }, vue: { modelValue: "" } },
  { name: "Composer running with queue", block: "Composer", props: { sending: true, queued: "later" }, svelte: { value: "hi" }, vue: { modelValue: "hi" } },
  { name: "Composer with menu and highlights", block: "Composer", props: { menuOpen: true, menuIndex: 0, menuItems: slash, highlights: [{ text: "a ", mark: false }, { text: "@b", mark: true }], busy: true, busyText: "Stopping…" }, svelte: { value: "a @b" }, vue: { modelValue: "a @b" } },
  { name: "ContextGauge", block: "ContextGauge", props: { events: [{ type: "ContextPressure", payload: { utilizationPct: 91, level: "critical", tokensUsed: 9100, tokensAvailable: 900 } }] } },
  { name: "ContextGauge empty", block: "ContextGauge", props: { events: [] } },
  { name: "ContextChart", block: "ContextChart", props: { timeline: contextTimeline(calls, 4000), selectedId: 2 } },
  { name: "ContextAttribution", block: "ContextAttribution", props: { attribution: attributeContext(calls[0]!, 4000) } },
  { name: "ContextAttribution ranked", block: "ContextAttribution", props: { attribution: attributeContext(calls[1]!, 4000), ranked: true } },
  { name: "ContextFindings", block: "ContextFindings", props: { findings: contextFindings([call(1, { systemPrompt: text(900) })], 1000) }, svelte: { onInspect: noop }, vue: { onInspect: noop } },
  { name: "VirtualList", block: "VirtualList", props: { items: [{ key: "a" }, { key: "b" }], label: "Rows" }, slots: itemSlot },
  { name: "ReceiptCard signed and valid", block: "ReceiptCard", props: { receipt: signedReceipt, signature: "valid" } },
  { name: "ReceiptCard signed, not checked", block: "ReceiptCard", props: { receipt: signedReceipt } },
  { name: "ReceiptCard unsigned", block: "ReceiptCard", props: { receipt: receipt } },
  { name: "ReceiptCard one call", block: "ReceiptCard", props: { receipt: { ...receipt, toolCallStats: { ok: 1, failed: 0 } } } },
  { name: "ReceiptCard call counts reworded", block: "ReceiptCard", props: { receipt: receipt, labels: { callsOk: "{n} gelungen", callsFailed: "calls failed" } } },
  { name: "ReceiptCard redacted signed copy", block: "ReceiptCard", props: { receipt: signedReceipt, signature: "invalid", redacted: true } },
  { name: "ReceiptCard every section, reworded", block: "ReceiptCard", props: { receipt: fullReceipt, signature: "invalid", labels: { heading: "Quittung", copy: "Kopieren" } } },
  { name: "ReceiptCard no receipt", block: "ReceiptCard", props: { receipt: null } },
  { name: "ReceiptCard no receipt, host reason", block: "ReceiptCard", props: { receipt: undefined, noneReason: "This turn is paused on an approval." } },
  { name: "ReceiptCard unreadable", block: "ReceiptCard", props: { receipt: "nope" } },
];

/** A block looked up by export name in either package (both barrels export components as values of differing types). */
const blockOf = (blocks: object, name: string): unknown => Reflect.get(blocks, name);

const renderBlock = async (side: "svelte" | "vue", name: string, props: Props, slots?: Case["slots"]): Promise<string> => {
  if (side === "svelte") {
    const component = blockOf(svelteBlocks, name);
    if (!isSvelteComponent(component)) throw new Error(`${name} is not a Svelte component`);
    return renderSvelte(component, { ...props, ...slots?.svelte }).replace(/<!--[^]*?-->/g, "");
  }
  const component = blockOf(vueBlocks, name);
  if (!isVueComponent(component)) throw new Error(`${name} is not a Vue component`);
  return renderVue(component, props, slots?.vue);
};

describe("each Vue block renders the same structure, hooks and aria as the Svelte block", () => {
  for (const c of CASES) {
    test(c.name, async () => {
      const svelteHtml = await renderBlock("svelte", c.block, { ...c.props, ...c.svelte }, c.slots);
      const vueHtml = await renderBlock("vue", c.block, { ...c.props, ...c.vue }, c.slots);
      expect(signature(vueHtml)).toEqual(signature(svelteHtml));
    });
  }

  test("Toaster", async () => {
    const t = toast();
    const svelteHtml = await renderBlock("svelte", "Toaster", { toaster: t });
    const vueHtml = await renderBlock("vue", "Toaster", { toaster: t });
    expect(signature(vueHtml)).toEqual(signature(svelteHtml));
  });

  test("Composer drop-in (a ui-core controller)", async () => {
    const mk = () => {
      const c = createComposer({ commands: [{ name: "clear", summary: "Clear the chat", icon: "x" }], onSend: noop });
      c.setText("/cl", 3);
      return c;
    };
    const svelteHtml = await renderBlock("svelte", "Composer", { composer: mk() });
    const vueHtml = await renderBlock("vue", "Composer", { composer: mk() });
    expect(signature(vueHtml)).toEqual(signature(svelteHtml));
  });
});

describe("the conformance cases cover every block the Svelte binding exports as a component", () => {
  test("no Svelte block is left without a case", () => {
    const covered = new Set([...CASES.map((c) => c.block), "Toaster", "Composer"]);
    // Primitives and parts with their own tests in blocks.test.ts; the rest must appear above.
    const exempt = new Set(["RaButton", "RaIcon", "RaStatus", "Tooltip", "ApprovalParams", "QuestionReply"]);
    const svelteComponents = Object.keys(svelteBlocks).filter((k) => /^[A-Z]/.test(k) && typeof Reflect.get(svelteBlocks, k) === "function");
    // Blocks that ship in the Svelte binding first. Each entry is a debt with a release: remove it when the Vue block lands.
    // Empty since 0.20.1 (ReceiptCard was Svelte-only in 0.20.0; the Vue block landed in 0.20.1).
    const svelteFirst = new Set<string>([]);
    expect(svelteComponents.length).toBeGreaterThan(15);
    expect(svelteComponents.filter((k) => !covered.has(k) && !exempt.has(k) && !svelteFirst.has(k))).toEqual([]);
    expect(svelteComponents.filter((k) => !(k in vueBlocks) && !svelteFirst.has(k))).toEqual([]);
    // A Svelte-first entry must be real debt: exported by Svelte and still absent from Vue.
    for (const k of svelteFirst) {
      expect(svelteComponents.includes(k), k).toBe(true);
      expect(k in vueBlocks, `${k} now has a Vue block: remove it from svelteFirst`).toBe(false);
    }
  });
});
