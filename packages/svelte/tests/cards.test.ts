/** Rendered-component pins for the approval and question cards and the config form shell: SSR under bun, no DOM. */
import { describe, expect, test } from "bun:test";
import { htmlSnippet, htmlSnippetOf, registerSvelteLoader, renderToHtml } from "./render.js";

registerSvelteLoader();
const { ApprovalCard, ApprovalParams, QuestionCard, QuestionReply, QuestionForm, ConfigSection, FieldRow, ListField } = await import("../src/components/index.js");

const noop = () => {};
const approval = { runId: "r1", gateId: "g1", toolName: "file-write", args: { path: "/w/a.txt", content: "hello" } };
const approvalCard = (props: Record<string, unknown> = {}): string =>
  renderToHtml(ApprovalCard, { approval, onApprove: noop, onDeny: noop, ...props } as never);
const actions = (html: string): string[] => [...html.matchAll(/data-action="([a-z-]+)"/g)].map((m) => m[1] ?? "");
const clean = (html: string): string => html.replace(/<!--[^]*?-->/g, "");

describe("ApprovalCard", () => {
  test("names the tool and shows one row per parameter, with the buttons that fit", () => {
    const html = clean(approvalCard({ onHide: noop }));
    expect(html).toContain("Waiting on you");
    expect(html).toContain("The agent wants to run");
    expect(html).toContain("file-write");
    expect(html).toMatch(/<dt[^>]*>path<\/dt>/);
    expect(html).toContain("/w/a.txt");
    expect(actions(html)).toEqual(["approve", "deny", "hide"]);
    expect(html).toContain('data-ra-tool="file-write"');
    expect(html).toContain('data-gate-id="g1"');
  });

  test("Dismiss that only hides (onHide) and Dismiss that decides (onDismiss) are different buttons; onDismiss wins; neither draws none", () => {
    expect(actions(approvalCard({ onHide: noop }))).toContain("hide");
    expect(actions(approvalCard({ onHide: noop }))).not.toContain("dismiss");
    expect(actions(approvalCard({ onDismiss: noop }))).toContain("dismiss");
    expect(actions(approvalCard({ onDismiss: noop }))).not.toContain("hide");
    expect(actions(approvalCard({ onHide: noop, onDismiss: noop }))).toEqual(["approve", "deny", "dismiss"]);
    expect(actions(approvalCard())).toEqual(["approve", "deny"]);
  });

  test("the detail sentence is separated from the tool name by a space", () => {
    const html = clean(approvalCard({ labels: { detail: "The run is paused" } }));
    expect(html).toContain("</span>. The run is paused");
    expect(html).not.toContain("</span>.The run is paused");
  });

  test("a sub-agent is named as the one asking", () => {
    const html = clean(approvalCard({ approval: { ...approval, subAgent: "researcher" } }));
    expect(html).toContain('data-testid="approval-sub-agent"');
    expect(html).toContain("researcher");
    expect(html).toContain("wants to run");
    expect(html).not.toContain("The agent wants to run");
  });

  test("busy swaps the buttons for the status line in the host's words; an error shows as an alert", () => {
    const busy = clean(approvalCard({ busy: "approve", busyText: "Starting the run…", onHide: noop }));
    expect(actions(busy)).toEqual([]);
    expect(busy).toContain("Starting the run…");
    expect(busy).toContain('data-mode="busy"');
    expect(clean(approvalCard({ busy: "deny" }))).toContain("Sending the denial…");
    expect(clean(approvalCard({ busy: "dismiss" }))).toContain("Dismissing…");
    const err = clean(approvalCard({ error: "config changed" }));
    expect(err).toContain('role="alert"');
    expect(err).toContain("config changed");
    expect(err).toContain('data-mode="decide"');
  });

  test("mask redacts parameter text; without it values show as they are", () => {
    const secret = { ...approval, args: { header: "Bearer sk-abcdefghijklmnop12345" } };
    const mask = (t: string) => t.replace(/sk-[a-z0-9]+/g, "[redacted]");
    expect(clean(approvalCard({ approval: secret, mask }))).not.toContain("sk-abcdefghijklmnop12345");
    expect(clean(approvalCard({ approval: secret, mask }))).toContain("[redacted]");
    expect(clean(approvalCard({ approval: secret }))).toContain("sk-abcdefghijklmnop12345");
  });

  test("labels reword every string; snippets replace the header and the button row", () => {
    const html = clean(approvalCard({ labels: { heading: "Needs you", approve: "Allow", deny: "Refuse", note: "" } }));
    expect(html).toContain("Needs you");
    expect(html).toContain("Allow");
    expect(html).toContain("Refuse");
    expect(html).not.toContain("The run is paused here");
    const custom = clean(
      approvalCard({
        header: htmlSnippetOf((h: { heading: string }) => `<h4 id="head">${h.heading}</h4>`),
        actions: htmlSnippetOf((a: { mode: string }) => `<div id="acts">${a.mode}</div>`),
      }),
    );
    expect(custom).toContain('<h4 id="head">Waiting on you</h4>');
    expect(custom).toContain('<div id="acts">decide</div>');
    expect(actions(custom)).toEqual([]);
  });
});

describe("ApprovalParams", () => {
  test("a short command shows its row and no expander", () => {
    const html = clean(renderToHtml(ApprovalParams, { args: { command: "which gh; gh --version" } } as never));
    expect(html).toMatch(/<dt[^>]*>command<\/dt>/);
    expect(html).not.toContain("approval-params-toggle");
  });

  test("a long or structured value shows the summary and a toggle, never both views", () => {
    const args = { content: `${"z".repeat(220)}\nline2` };
    const summary = clean(renderToHtml(ApprovalParams, { args } as never));
    expect(summary).toContain('data-testid="approval-params"');
    expect(summary).toContain("Show full parameters");
    expect(summary).not.toContain("z".repeat(220));
    const full = clean(renderToHtml(ApprovalParams, { args, open: true } as never));
    expect(full).toContain('data-testid="approval-params-full"');
    expect(full).not.toContain('data-testid="approval-params"');
    expect(full).toContain("Show summary");
    expect(full).toContain("z".repeat(220));
  });

  test("no parameters draw nothing", () => {
    expect(clean(renderToHtml(ApprovalParams, { args: null } as never)).trim()).toBe("");
  });
});

const question = (over: Record<string, unknown> = {}) => ({ runId: "r1", interactionId: "i1", kind: "text", prompt: "Which region?", schema: {}, ...over });
const questionCard = (q: Record<string, unknown> = {}, props: Record<string, unknown> = {}): string =>
  clean(renderToHtml(QuestionCard, { question: question(q), onReply: noop, ...props } as never));

describe("QuestionCard", () => {
  test("shows the question and a reply control shaped by its kind", () => {
    const text = questionCard();
    expect(text).toContain("The agent asks you");
    expect(text).toContain("Which region?");
    expect(text).toContain('data-control="text"');
    expect(text).toContain('placeholder="Type your answer"');
    const confirm = questionCard({ kind: "confirmation" });
    expect(actions(confirm)).toEqual(["yes", "no"]);
    expect(confirm).toContain("Or type a different answer");
    const choice = questionCard({ kind: "choice", schema: { options: ["eu", "us"] } });
    expect([...choice.matchAll(/data-option="([a-z]+)"/g)].map((m) => m[1])).toEqual(["eu", "us"]);
    const form = questionCard({ kind: "form", schema: { fields: [{ name: "name", label: "Name", required: true }, { name: "ok", type: "boolean" }] } });
    expect(form).toContain("Name *");
    expect(form).toContain('type="checkbox"');
    expect(form).not.toContain('placeholder="Type your answer"');
  });

  test("a structured ask replaces the kind's control with the typed form; a snippet can replace that form", () => {
    const questions = [{ id: "env", prompt: "Where?", type: "single-choice", options: [{ label: "Staging", value: "stg" }] }, { id: "n", prompt: "How many?", type: "number" }];
    const html = questionCard({ questions });
    expect(html).toContain('data-testid="structured-question-form"');
    expect(html).toContain("Where?");
    expect(html).toContain("Staging");
    expect(html).toContain("Send answers");
    const custom = questionCard({ questions }, { structured: htmlSnippetOf((s: { questions: unknown[] }) => `<div id="mine">${s.questions.length}</div>`) });
    expect(custom).toContain('<div id="mine">2</div>');
    expect(custom).not.toContain("structured-question-form");
  });

  test("Dismiss that only hides (onHide) and Dismiss that decides (onDismiss) are different; neither draws none", () => {
    expect(actions(questionCard({}, { onHide: noop }))).toEqual(["hide"]);
    expect(actions(questionCard({}, { onDismiss: noop }))).toEqual(["dismiss"]);
    expect(actions(questionCard({}, { onHide: noop, onDismiss: noop }))).toEqual(["dismiss"]);
    expect(actions(questionCard())).toEqual([]);
  });

  test("busy swaps the controls for the status line of what is in flight; an error shows as an alert", () => {
    const reply = questionCard({}, { busy: "reply", onDismiss: noop });
    expect(reply).toContain("Sending your answer…");
    expect(reply).not.toContain("<input");
    expect(actions(reply)).toEqual([]);
    expect(questionCard({}, { busy: "dismiss" })).toContain("Dismissing…");
    const err = questionCard({}, { error: "Fill in Name" });
    expect(err).toContain('role="alert"');
    expect(err).toContain("Fill in Name");
  });

  test("labels reword the strings; the reply snippet replaces the control", () => {
    const html = questionCard({ kind: "confirmation" }, { labels: { heading: "Question", yes: "Sí", no: "No gracias", note: "" }, onHide: noop });
    expect(html).toContain("Question");
    expect(html).toContain("Sí");
    expect(html).toContain("No gracias");
    expect(html).not.toContain("paused here");
    const custom = questionCard({}, { reply: htmlSnippetOf((r: { question: { prompt: string } }) => `<div id="mine">${r.question.prompt}</div>`) });
    expect(custom).toContain('<div id="mine">Which region?</div>');
    expect(custom).not.toContain("data-ra-question-reply");
  });
});

describe("QuestionReply and QuestionForm on their own", () => {
  test("QuestionReply with a choice kind lists the options", () => {
    const html = clean(renderToHtml(QuestionReply, { kind: "choice", schema: { options: ["a", "b"] }, onSend: noop } as never));
    expect(html).toContain('data-option="a"');
    expect(html).toContain('data-option="b"');
  });

  test("QuestionForm marks an optional question and offers 'No answer' only when it is optional", () => {
    const html = clean(
      renderToHtml(QuestionForm, {
        questions: [
          { id: "a", prompt: "Pick", type: "single-choice", options: [{ label: "One", value: "1" }] },
          { id: "b", prompt: "Maybe", type: "boolean", required: false },
        ],
        onSend: noop,
      } as never),
    );
    expect(html).toContain("Maybe (optional)");
    expect(html.match(/No answer/g)?.length).toBe(1);
    expect(html).toContain(">Choose<");
  });
});

describe("ConfigSection", () => {
  const section = (props: Record<string, unknown> = {}): string =>
    clean(renderToHtml(ConfigSection, { id: "tools", title: "Tools", open: false, onToggle: noop, children: htmlSnippet('<p id="body">inside</p>'), ...props } as never));

  test("collapsed: a header button that says it is closed and no body", () => {
    const html = section({ icon: "bolt" });
    expect(html).toContain('id="ra-config-head-tools"');
    expect(html).toContain('aria-expanded="false"');
    // No body is rendered, so the button must not point at a panel id that is not in the page.
    expect(html).not.toContain("aria-controls");
    expect(html).toContain('data-ra-icon="bolt"');
    expect(html).not.toContain('id="body"');
  });

  test("open: the body shows in a labelled region", () => {
    const html = section({ open: true });
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-controls="ra-config-panel-tools"');
    expect(html).toContain('id="ra-config-panel-tools"');
    expect(html).toContain('id="body"');
    expect(html).toContain('role="region"');
  });

  test("flat: always open, a heading instead of a button; hideTitle keeps the heading for screen readers", () => {
    const flat = section({ flat: true });
    expect(flat).not.toContain("<button");
    expect(flat).toContain("<h3");
    expect(flat).toContain('id="body"');
    expect(section({ flat: true, hideTitle: true })).toContain('class="sr-only');
  });

  test("idPrefix sets the element ids a host scrolls to; head is the summary beside the title", () => {
    const html = section({ idPrefix: "acp", head: htmlSnippet("<b>3 tools</b>") });
    expect(html).toContain('id="acp-section-tools"');
    expect(html).toContain("<b>3 tools</b>");
  });
});

describe("FieldRow", () => {
  test("the label targets the control and the help text carries the id aria-describedby points at", () => {
    const html = clean(renderToHtml(FieldRow, { label: "Model", for: "model", description: "Which model runs.", control: htmlSnippet('<input id="model" />') } as never));
    expect(html).toContain('<label class="label svelte-');
    expect(html).toContain('for="model"');
    expect(html).toContain('id="model-hint"');
    expect(html).toContain("Which model runs.");
    expect(html).toContain('<input id="model" />');
  });

  test("without `for` the label is plain text", () => {
    const html = clean(renderToHtml(FieldRow, { label: "Status", description: "x" } as never));
    expect(html).not.toContain("<label");
    expect(html).toContain("Status");
  });
});

describe("ListField", () => {
  const list = (props: Record<string, unknown> = {}): string =>
    clean(renderToHtml(ListField, { id: "f", items: [], onAdd: noop, onRemove: noop, ...props } as never));

  test("an empty list shows only the add row", () => {
    const html = list();
    expect(html).not.toContain("<ul");
    expect(html).toContain('id="f"');
    expect(actions(html)).toEqual(["add"]);
  });

  test("each entry has a remove button named after it; the variant is a hook", () => {
    const html = list({ items: ["rm -rf", "sudo"], variant: "rows" });
    expect(html).toContain('aria-label="Remove rm -rf"');
    expect(html).toContain('aria-label="Remove sudo"');
    expect(html).toContain('data-variant="rows"');
    expect(html.match(/data-ra-list-item/g)?.length).toBe(2);
  });

  test("an issue shows under its own entry as an alert", () => {
    const html = list({ items: ["a", "a"], issues: [{ index: 1, message: "a is listed twice" }] });
    expect(html.match(/role="alert"/g)?.length).toBe(1);
    expect(html).toContain("a is listed twice");
  });

  test("another entry shape: `text` labels it and the item snippet draws it; extras and below render", () => {
    const html = list({
      items: [{ path: "/data" }],
      text: (r: { path: string }) => r.path,
      item: htmlSnippetOf((x: { text: string }) => `<span id="row">${x.text}</span>`),
      draftExtras: htmlSnippet('<span id="extras">x</span>'),
      below: htmlSnippet('<p id="below">y</p>'),
    });
    expect(html).toContain('<span id="row">/data</span>');
    expect(html).toContain('id="extras"');
    expect(html).toContain('id="below"');
  });

  test("labels reword the strings; suggestions become a datalist", () => {
    const html = list({ labels: { add: "Añadir", placeholder: "Frase" }, suggestions: ["ls", "cat"] });
    expect(html).toContain("Añadir");
    expect(html).toContain('placeholder="Frase"');
    expect(html).toContain('list="f-suggest"');
    expect(html).toContain('<option value="ls">');
  });
});
