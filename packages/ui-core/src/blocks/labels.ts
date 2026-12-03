/**
 * Default strings and label types for the drop-in UI blocks (cards, composer, list field, context
 * charts, markdown). Every binding (`@reactive-agents/svelte/components`, `@reactive-agents/react`)
 * ships the same English defaults and lets a host reword any subset through a `labels` prop, so the
 * strings live here once. Pure data: no DOM, no framework.
 */

/** Every visible string of the `ApprovalCard`, so a host can translate or reword it. Pass any subset as `labels`. */
export interface ApprovalCardLabels {
  /** The status line at the top. */
  heading: string;
  /** Before the tool name, when the agent itself asks. */
  agentWants: string;
  /** Before the tool name, after the sub-agent's name. */
  subAgentWants: string;
  /** A sentence after the tool name ("" for none). */
  detail: string;
  approve: string;
  deny: string;
  /** The Dismiss button (it hides the card, or sends a Dismiss decision: the host chose). */
  dismiss: string;
  /** Leaves the deny-reason row. */
  back: string;
  /** The line beside the buttons ("" for none). */
  note: string;
  reasonPlaceholder: string;
  reasonLabel: string;
  /** Status while an Approve is on its way. */
  busyApprove: string;
  busyDeny: string;
  busyDismiss: string;
  showFull: string;
  showSummary: string;
}

/** English defaults for {@link ApprovalCardLabels}. */
export const DEFAULT_APPROVAL_LABELS: ApprovalCardLabels = {
  heading: "Waiting on you",
  agentWants: "The agent wants to run",
  subAgentWants: "wants to run",
  detail: "",
  approve: "Approve",
  deny: "Deny",
  dismiss: "Dismiss",
  back: "Back",
  note: "The run is paused here until you decide.",
  reasonPlaceholder: "Tell the agent why (optional)",
  reasonLabel: "Reason for denying",
  busyApprove: "Running the tool…",
  busyDeny: "Sending the denial…",
  busyDismiss: "Dismissing…",
  showFull: "Show full parameters",
  showSummary: "Show summary",
};

/** Every visible string of the `QuestionCard`, so a host can translate or reword it. Pass any subset as `labels`. */
export interface QuestionCardLabels {
  heading: string;
  dismiss: string;
  /** The line beside the Dismiss button ("" for none). */
  note: string;
  busyReply: string;
  busyDismiss: string;
  yes: string;
  no: string;
  /** Submit button of a form or of the free-text box. */
  send: string;
  /** Submit button of a structured form. */
  sendAnswers: string;
  textPlaceholder: string;
  /** Placeholder of the free-text box beside yes/no or options. */
  otherPlaceholder: string;
  textLabel: string;
  /** "Fill in a, b" before the missing field names. */
  fillIn: string;
  optionalSuffix: string;
  noAnswer: string;
  choose: string;
  somethingElse: string;
  orSomethingElse: string;
}

/** English defaults for {@link QuestionCardLabels}. */
export const DEFAULT_QUESTION_LABELS: QuestionCardLabels = {
  heading: "The agent asks you",
  dismiss: "Dismiss",
  note: "The run is paused here until you answer.",
  busyReply: "Sending your answer…",
  busyDismiss: "Dismissing…",
  yes: "Yes",
  no: "No",
  send: "Send answer",
  sendAnswers: "Send answers",
  textPlaceholder: "Type your answer",
  otherPlaceholder: "Or type a different answer",
  textLabel: "Your answer",
  fillIn: "Fill in",
  optionalSuffix: "(optional)",
  noAnswer: "No answer",
  choose: "Choose",
  somethingElse: "Something else",
  orSomethingElse: "Or type something else",
};

/** Every visible string of the `ListField`. Pass any subset as `labels`. */
export interface ListFieldLabels {
  add: string;
  /** Accessible name of the entry box. */
  entry: string;
  /** Placeholder of the entry box. */
  placeholder: string;
  /** Accessible name of the list. */
  list: string;
  /** "Remove" before the entry text. */
  remove: string;
  /** After the entry text: "<entry> is already listed." */
  alreadyListed: string;
}

/** English defaults for {@link ListFieldLabels}. */
export const DEFAULT_LIST_FIELD_LABELS: ListFieldLabels = {
  add: "Add",
  entry: "New entry",
  placeholder: "Add, then Enter",
  list: "Entries",
  remove: "Remove",
  alreadyListed: "is already listed.",
};

/** Every visible string of the `Composer`, so a host can translate or reword it. Pass any subset as `labels`. */
export interface ComposerLabels {
  /** Accessible name of the textarea. */
  input: string;
  placeholder: string;
  /** Placeholder while a run is going. */
  placeholderRunning: string;
  /** Accessible name and tooltip of the send button. */
  send: string;
  queue: string;
  stop: string;
  /** Tooltip of the send button in its queue state. */
  queueTip: string;
  /** Visible text on the queue button. */
  queueShort: string;
  /** "Queued:" before the preview in the queued strip. */
  queuedPrefix: string;
  queuedWaiting: string;
  sendNow: string;
  /** Accessible name of the strip's clear button. */
  clearQueued: string;
  /** Visible text of the strip's clear button. */
  clear: string;
  /** After the `/` key hint. */
  commandsHint: string;
  enterSend: string;
  enterQueue: string;
  newLine: string;
  /** After the Esc key hint (while a message is queued). */
  clearHint: string;
  /** Accessible name of the slash menu. */
  menu: string;
}

/** English defaults for {@link ComposerLabels}. */
export const DEFAULT_COMPOSER_LABELS: ComposerLabels = {
  input: "Message",
  placeholder: "Message the agent",
  placeholderRunning: "Reply in progress. Type to queue your next message",
  send: "Send message",
  queue: "Queue message",
  stop: "Stop reply",
  queueTip: "Queue: sent when this reply finishes",
  queueShort: "Queue",
  queuedPrefix: "Queued:",
  queuedWaiting: "sends when this run ends",
  sendNow: "Send now",
  clearQueued: "Clear queued message",
  clear: "Clear",
  commandsHint: "commands",
  enterSend: "send",
  enterQueue: "queue",
  newLine: "new line",
  clearHint: "clear",
  menu: "Slash commands",
};

/** Every visible string of the context components, so a host can translate or reword them. Pass any subset as `labels`. */
export interface ContextLabels {
  /** `ContextGauge` heading when a real window reading exists. */
  gaugeWindow: string;
  /** `ContextGauge` heading when it is showing iteration progress instead. */
  gaugeProgress: string;
  /** `ContextGauge` text when nothing has been reported. */
  gaugeEmpty: string;
  /** `ContextGauge` token count: `{n}` is replaced. */
  gaugeTokens: string;
  /** `ContextGauge` free tokens: `{n}` is replaced. */
  gaugeAvailable: string;
  /** `ContextGauge` progress line: `{i}` and `{max}` are replaced. */
  gaugeIterationOf: string;
  /** `ContextGauge` note when it shows iteration progress. */
  gaugeFallbackNote: string;
  /** Badge: every number rests on recorded counts. */
  recorded: string;
  /** Badge: some slices are estimated. */
  partlyEstimated: string;
  /** Badge: every number is an estimate. */
  estimated: string;
  /** Tooltip for the `recorded` badge. */
  recordedWhy: string;
  /** Tooltip for the `partly estimated` badge. */
  mixedWhy: string;
  /** Tooltip for the `estimated` badge. */
  estimatedWhy: string;
  /** Shown when a call has no attributable text. */
  nothingAttributed: string;
  /** Row value when a slice was never recorded. */
  notRecorded: string;
  /** Tooltip for a `not recorded` row that carries no note of its own. */
  notRecordedWhy: string;
  showTable: string;
  tableCaption: string;
  /** Chart label ("Context size per model call"). */
  chartLabel: string;
  /** Chart axis, left end: followed by the iteration number. */
  iteration: string;
  /** Chart axis centre when the window is known: `{size}` is replaced. */
  windowKnown: string;
  /** Chart axis centre when it is not. */
  windowUnknown: string;
  /** `ContextFindings` severity words. */
  critical: string;
  warning: string;
  note: string;
  /** `ContextFindings` per-row action. */
  inspect: string;
  showFewer: string;
  /** "Show all N findings": `{n}` is replaced. */
  showAll: string;
  findingsLabel: string;
}

/** Replace each `{name}` in a label template with its value (a missing name becomes empty text). */
export function fillLabel(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? ""));
}

/** English defaults for {@link ContextLabels}. */
export const DEFAULT_CONTEXT_LABELS: ContextLabels = {
  gaugeWindow: "Context window",
  gaugeProgress: "Iteration progress",
  gaugeEmpty: "No context pressure reported yet. The framework reports it as the window fills.",
  gaugeTokens: "{n} tokens",
  gaugeAvailable: "{n} available",
  gaugeIterationOf: "Iteration {i} of {max}",
  gaugeFallbackNote: "No context window reading: shown as iteration progress",
  recorded: "recorded",
  partlyEstimated: "partly estimated",
  estimated: "estimated",
  recordedWhy: "Section sizes were recorded for this call and scaled so the slices add up to the input tokens the provider reported. Providers report one input count per call, never one per section.",
  mixedWhy: "Some slices rest on recorded sizes and some only on a characters-per-token estimate. Slices marked ~ are estimated.",
  estimatedWhy: "This trace has no per-section sizes, so these numbers are estimated from the recorded text at about 4 characters per token.",
  nothingAttributed: "No text was recorded for this call, so nothing can be attributed.",
  notRecorded: "not recorded",
  notRecordedWhy: "Not recorded in this trace.",
  showTable: "Show as a table",
  tableCaption: "Context window by section",
  chartLabel: "Context size per model call",
  iteration: "iteration",
  windowKnown: "dashed line: {size} token window",
  windowUnknown: "window size unknown: absolute tokens",
  critical: "Critical",
  warning: "Warning",
  note: "Note",
  inspect: "Inspect call",
  showFewer: "Show fewer",
  showAll: "Show all {n} findings",
  findingsLabel: "Context findings",
};

/** Every visible string of the `Markdown` block. Pass any subset as `labels`. */
export interface MarkdownLabels {
  copy: string;
  copyCodeLabel: string;
  copySourceLabel: string;
  copySourceTip: string;
}

/** English defaults for {@link MarkdownLabels}. */
export const DEFAULT_MARKDOWN_LABELS: MarkdownLabels = {
  copy: "Copy",
  copyCodeLabel: "Copy code block",
  copySourceLabel: "Copy markdown source",
  copySourceTip: "Copy as Markdown",
};

/** The headings and button text of the `ReceiptCard`, so a host can translate or reword them. Pass any subset as `labels`. */
export interface ReceiptCardLabels {
  /** The card's name. */
  heading: string;
  /** The line under the name: what a receipt is. */
  sub: string;
  /** Before the confidence percentage. */
  confidence: string;
  /** After the confidence percentage: what the number is confidence in. */
  confidenceOf: string;
  tools: string;
  /** Shown when no tool had a successful call. */
  noTools: string;
  /**
   * The count of tool calls that succeeded: `{n}` is replaced by the number. Word it so it reads
   * right for any count, one included (the default is "calls ok: {n}"). A label with no `{n}`
   * is drawn after the number, as in 0.20.0.
   */
  callsOk: string;
  /** The count of tool calls that failed: `{n}` is replaced, same rules as `callsOk`. */
  callsFailed: string;
  deliverables: string;
  produced: string;
  missing: string;
  interventions: string;
  /** Before an intervention's iteration number. */
  iteration: string;
  evidence: string;
  effects: string;
  provenance: string;
  signature: string;
  copy: string;
  copied: string;
  showRaw: string;
}

/** English defaults for {@link ReceiptCardLabels}. */
export const DEFAULT_RECEIPT_LABELS: ReceiptCardLabels = {
  heading: "Receipt",
  sub: "Evidence about how the answer was produced",
  confidence: "Confidence",
  confidenceOf: "in the verdict, not in the answer",
  tools: "Tools used",
  noTools: "No tool had a successful call",
  callsOk: "calls ok: {n}",
  callsFailed: "calls failed: {n}",
  deliverables: "Declared deliverables",
  produced: "Produced",
  missing: "Missing",
  interventions: "Harness interventions",
  iteration: "Iteration",
  evidence: "Evidence",
  effects: "Recovered tool effects",
  provenance: "Provenance",
  signature: "Signature",
  copy: "Copy raw JSON",
  copied: "Copied",
  showRaw: "Raw receipt JSON",
};

/** A count label cut around its number, so a binding can draw the number in its own element. */
export interface CountLabelParts {
  readonly before: string;
  /** The number as text. */
  readonly count: string;
  readonly after: string;
}

/**
 * Cut a count label (`callsOk`, `callsFailed` of {@link ReceiptCardLabels}) around its `{n}` slot.
 * `fillLabel` fills any other slot. A label with no `{n}` puts the number first and the label
 * after it. The three parts joined are the whole text.
 */
export function countLabelParts(template: string, count: number): CountLabelParts {
  const at = template.indexOf("{n}");
  if (at < 0) return { before: "", count: String(count), after: ` ${template}` };
  const fill = (part: string): string => fillLabel(part, { n: count });
  return { before: fill(template.slice(0, at)), count: String(count), after: fill(template.slice(at + 3)) };
}
