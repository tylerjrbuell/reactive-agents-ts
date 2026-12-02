/**
 * Human-in-the-loop cards: `ApprovalCard` (an approval gate), `QuestionCard` (a
 * `request_user_input` question) and the parts they are built from. The cards own only their own
 * UI state; the host performs the decision and passes `busy` and `error` back. The rules come from
 * ui-core (`approvalCardMode`, `questionCardMode`, `cardDismissKind`, `buildAnswers`, ...).
 */
import { defineComponent, Fragment, h, ref, type PropType, type VNode } from "vue";
import {
  approvalArgRows,
  approvalArgsNeedDetail,
  approvalCardMode,
  approvalFullArgs,
  buildAnswers,
  cardDismissKind,
  choiceOptions,
  denyReasonOf,
  formFields,
  formValue,
  freeTextAnswer,
  isRequired,
  otherKey,
  questionCardMode,
  questionsOf,
  replyControl,
  type ApprovalDecision,
  type ApprovalRequest,
  type ParamMask,
  type QuestionBusy,
  type QuestionDraft,
  type QuestionRequest,
  type StructuredAnswerValue,
  type StructuredQuestion,
} from "@reactive-agents/ui-core";
import {
  DEFAULT_APPROVAL_LABELS,
  DEFAULT_QUESTION_LABELS,
  type ApprovalCardLabels,
  type QuestionCardLabels,
} from "@reactive-agents/ui-core";
import type { IconRegistry } from "./icons.js";
import { RaButton, RaIcon, RaStatus } from "./primitives.js";
import { componentUid, listenerPresence } from "./utils.js";

/** A prop that takes any value (a tool's arguments, a schema): every runtime type passes Vue's check. */
const ANY_VALUE: PropType<unknown> = [Object, Array, String, Number, Boolean];

/** The text a native input event carries (`""` when the target is not an input). */
const valueOf = (e: Event): string => (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement ? e.target.value : "");

/**
 * The parameters of a gated tool call, shown once: one quiet row per argument (long values clipped
 * to a line) and, when a row loses something (a long, multi-line or nested value), a toggle that
 * swaps the rows for the full text. Summary and full text are never visible together. `mask`
 * redacts credential-shaped text in both. Hooks: `data-testid` `approval-params`,
 * `approval-params-full`, `approval-params-toggle`.
 */
export const ApprovalParams = defineComponent({
  name: "RaApprovalParams",
  props: {
    args: { type: ANY_VALUE, default: undefined },
    /** Start with the full parameters shown instead of the summary rows. */
    open: { type: Boolean, default: false },
    /** Redacts text before it is shown. Default: values are shown as they are. */
    mask: { type: Function as PropType<ParamMask | undefined>, default: undefined },
    /** Text of the toggle in each state. */
    labels: { type: Object as PropType<{ showFull?: string; showSummary?: string } | undefined>, default: undefined },
  },
  setup(props) {
    // The initial state only: the person owns it after.
    const expanded = ref(props.open);
    return (): VNode | null => {
      const rows = approvalArgRows(props.args, props.mask);
      if (rows.length === 0) return null;
      const detail = approvalArgsNeedDetail(props.args) ? approvalFullArgs(props.args, props.mask) : "";
      const showFull = expanded.value && detail !== "";
      return h(Fragment, [
        showFull
          ? h("pre", { class: "ra-params-full", "data-testid": "approval-params-full" }, detail)
          : h(
              "dl",
              { class: "ra-params", "data-testid": "approval-params" },
              rows.flatMap((row) => [h("dt", { key: `k-${row.key}` }, row.key), h("dd", { key: `v-${row.key}` }, row.value)]),
            ),
        detail !== ""
          ? h(
              "button",
              {
                type: "button",
                class: "ra-params-toggle",
                "aria-expanded": showFull ? "true" : "false",
                "data-testid": "approval-params-toggle",
                onClick: () => (expanded.value = !expanded.value),
              },
              showFull ? (props.labels?.showSummary ?? DEFAULT_APPROVAL_LABELS.showSummary) : (props.labels?.showFull ?? DEFAULT_APPROVAL_LABELS.showFull),
            )
          : null,
      ]);
    };
  },
});

/**
 * The human-in-the-loop prompt for an approval gate: a run is paused on a tool call and the person
 * approves or denies it. Shows who wants to run which tool, its parameters (one row each, with a
 * full-text toggle), then Approve, Deny (which opens an optional reason) and Dismiss. The card owns
 * only its own UI state (the deny-reason row); the host performs the decision and passes `busy`,
 * `busyText` and `error` back.
 *
 * Events: `approve`; `deny(reason)` (`undefined` when left blank). Dismiss is one of two things and
 * the host picks which by the listener it attaches: `hide` only takes the card off the screen (the
 * approval stays pending elsewhere), `dismiss` is a decision the host sends (the card shows
 * `busy="dismiss"` while it is on its way). With both, `dismiss` wins. With neither there is no
 * Dismiss button.
 *
 * Customise with slots: `header` (the status line), `parameters` (the parameter block), `actions`
 * (the whole button row), `icon` (the icon of a button, by id), plus `labels` (every string),
 * `mask`, `icons`. Hooks: `data-ra-approval`, `data-ra-tool`, `data-mode`, `data-action` on every
 * button, `data-testid`.
 */
export const ApprovalCard = defineComponent({
  name: "RaApprovalCard",
  props: {
    /** The gated call. */
    approval: { type: Object as PropType<ApprovalRequest>, required: true },
    /** The decision in flight: the buttons are replaced by its status line. */
    busy: { type: String as PropType<ApprovalDecision | "dismiss" | undefined>, default: undefined },
    /** The status line while `busy`, in the host's wording; defaults to the label for the verb. */
    busyText: { type: String, default: undefined },
    /** Why the last decision was refused. */
    error: { type: String, default: undefined },
    /** Redacts parameter text before it is shown (credential-shaped tokens). */
    mask: { type: Function as PropType<ParamMask | undefined>, default: undefined },
    /** Start with the full parameters shown. */
    expanded: { type: Boolean, default: false },
    labels: { type: Object as PropType<Partial<ApprovalCardLabels> | undefined>, default: undefined },
    /** Registry that wins over the provided one. */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
  },
  emits: {
    approve: () => true,
    deny: (_reason: string | undefined) => true,
    hide: () => true,
    dismiss: () => true,
  },
  setup(props, { emit, slots }) {
    const has = listenerPresence();
    const denying = ref(false);
    const reason = ref("");
    const buttonIcon = (id: string) => (slots.icon ? slots.icon(id) : h(RaIcon, { name: id, icons: props.icons }));

    return (): VNode => {
      const labels = { ...DEFAULT_APPROVAL_LABELS, ...props.labels };
      const approval = props.approval;
      const mode = approvalCardMode({ busy: props.busy, denying: denying.value });
      const dismissKind = cardDismissKind({
        onHide: has("hide") ? () => emit("hide") : undefined,
        onDismiss: has("dismiss") ? () => emit("dismiss") : undefined,
      });
      const dismiss = dismissKind === "dismiss" ? () => emit("dismiss") : dismissKind === "hide" ? () => emit("hide") : undefined;
      const busyLine = props.busyText ?? (props.busy === "approve" ? labels.busyApprove : props.busy === "deny" ? labels.busyDeny : labels.busyDismiss);

      const children: (VNode | VNode[] | null | undefined)[] = [
        slots.header ? slots.header({ approval, heading: labels.heading }) : h("p", { class: "ra-card-h" }, [h(RaStatus, { tone: "attention", label: labels.heading })]),
        h("p", { class: "ra-card-what", "data-ra-approval-text": "" }, [
          approval.subAgent ? [h("span", { class: "ra-card-who", "data-testid": "approval-sub-agent" }, approval.subAgent), ` ${labels.subAgentWants}`] : labels.agentWants,
          " ",
          h("span", { class: "ra-card-tool" }, approval.toolName),
          ".",
          labels.detail ? ` ${labels.detail}` : null,
        ]),
        slots.parameters ? slots.parameters({ approval }) : h(ApprovalParams, { args: approval.args, open: props.expanded, mask: props.mask, labels }),
      ];
      if (props.error) children.push(h("p", { class: "ra-card-err ra-err", role: "alert" }, props.error));
      if (mode === "busy") {
        children.push(h("p", { class: "ra-card-busy", "aria-live": "polite" }, [h(RaStatus, { tone: "running", label: busyLine })]));
      } else if (slots.actions) {
        children.push(slots.actions({ mode, approve: () => emit("approve"), deny: (r?: string) => emit("deny", r), dismiss, busy: false }));
      } else if (mode === "deny-reason") {
        children.push(
          h(
            "form",
            {
              class: "ra-acts",
              "data-testid": "approval-deny-form",
              onSubmit: (e: Event) => {
                e.preventDefault();
                // The row and the typed reason stay until the host removes the card: a refused denial keeps both.
                emit("deny", denyReasonOf(reason.value));
              },
            },
            [
              h("input", {
                type: "text",
                value: reason.value,
                placeholder: labels.reasonPlaceholder,
                "aria-label": labels.reasonLabel,
                class: "ra-field ra-card-reason",
                onInput: (e: Event) => (reason.value = valueOf(e)),
              }),
              h(RaButton, { type: "submit", variant: "danger", "data-action": "deny-confirm" }, () => labels.deny),
              h(RaButton, { variant: "ghost", "data-action": "back", onClick: () => (denying.value = false) }, () => labels.back),
            ],
          ),
        );
      } else {
        children.push(
          h("div", { class: "ra-acts", "data-testid": "approval-actions" }, [
            h(RaButton, { variant: "primary", "data-action": "approve", onClick: () => emit("approve") }, () => [buttonIcon("check"), labels.approve]),
            h(RaButton, { variant: "danger", "data-action": "deny", onClick: () => (denying.value = true) }, () => labels.deny),
            dismiss ? h(RaButton, { variant: "ghost", "data-action": dismissKind, onClick: () => dismiss() }, () => labels.dismiss) : null,
            labels.note ? h("span", { class: "ra-card-note" }, labels.note) : null,
          ]),
        );
      }
      return h(
        "div",
        {
          class: "ra-card",
          "data-ra-approval": "",
          "data-ra-tool": approval.toolName,
          "data-mode": mode,
          "data-testid": "approval-card",
          "data-run-id": approval.runId,
          "data-gate-id": approval.gateId,
        },
        children,
      );
    };
  },
});

/**
 * The form for a structured `request_user_input`: several typed questions answered at once (single
 * or multi choice, yes/no, number, text). Required questions are marked, and a problem shows under
 * the question it belongs to. Sending emits `send` with the id-keyed answer map. The rules (what
 * is required, ranges, picks) come from ui-core `buildAnswers`. Controls are native elements styled
 * with the `--ra-*` variables. Hooks: `data-testid="structured-question-form"`.
 */
export const QuestionForm = defineComponent({
  name: "RaQuestionForm",
  props: {
    questions: { type: Array as PropType<readonly StructuredQuestion[]>, required: true },
    disabled: { type: Boolean, default: false },
    labels: { type: Object as PropType<Partial<QuestionCardLabels> | undefined>, default: undefined },
  },
  emits: {
    /** Called with the answer map once every question passes; the caller sends it. */
    send: (_answers: Readonly<Record<string, StructuredAnswerValue>>) => true,
  },
  setup(props, { emit }) {
    const uid = componentUid("sq");
    const draft = ref<QuestionDraft>({});
    const errors = ref<Readonly<Record<string, string>>>({});

    const set = (key: string, value: string | readonly string[]): void => {
      draft.value = { ...draft.value, [key]: value };
      if (errors.value[key] !== undefined) {
        const { [key]: _gone, ...rest } = errors.value;
        errors.value = rest;
      }
    };
    const picked = (q: StructuredQuestion): readonly string[] => {
      const v = draft.value[q.id];
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    };
    const text = (key: string): string => {
      const v = draft.value[key];
      return typeof v === "string" ? v : "";
    };
    const toggle = (q: StructuredQuestion, value: string, on: boolean): void => {
      const rest = picked(q).filter((v) => v !== value);
      set(q.id, on ? [...rest, value] : rest);
    };
    const submit = (): void => {
      const out = buildAnswers(props.questions, draft.value);
      if (!out.ok) {
        errors.value = out.errors;
        return;
      }
      errors.value = {};
      emit("send", out.answers);
    };

    return (): VNode => {
      const labels = { ...DEFAULT_QUESTION_LABELS, ...props.labels };
      const fid = (q: StructuredQuestion): string => `${uid}-${q.id}`;
      const label = (q: StructuredQuestion): string => `${q.prompt}${isRequired(q) ? "" : ` ${labels.optionalSuffix}`}`;
      const emptyLabel = (q: StructuredQuestion): string => (isRequired(q) ? labels.choose : labels.noAnswer);
      const yesNo = [
        { value: "yes", label: labels.yes },
        { value: "no", label: labels.no },
      ];
      const errorLine = (q: StructuredQuestion): VNode | null =>
        errors.value[q.id] ? h("p", { id: `${fid(q)}-error`, class: "ra-sq-err", role: "alert" }, errors.value[q.id]) : null;
      const invalid = (q: StructuredQuestion): string | undefined => (errors.value[q.id] !== undefined ? "true" : "false");
      const describedBy = (q: StructuredQuestion): string | undefined => (errors.value[q.id] ? `${fid(q)}-error` : undefined);
      const otherInput = (q: StructuredQuestion, placeholder: string): VNode =>
        h("input", {
          class: "ra-field ra-sq-field",
          type: "text",
          placeholder,
          "aria-label": `${q.prompt}: ${labels.somethingElse}`,
          value: text(otherKey(q.id)),
          onInput: (e: Event) => set(otherKey(q.id), valueOf(e)),
        });
      const select = (q: StructuredQuestion, options: readonly { value: string; label: string }[]): VNode =>
        h(
          "select",
          { class: "ra-field ra-sq-field", id: fid(q), "aria-invalid": invalid(q), onChange: (e: Event) => set(q.id, valueOf(e)) },
          [
            h("option", { value: "", disabled: isRequired(q), selected: text(q.id) === "" }, emptyLabel(q)),
            ...options.map((o) => h("option", { key: o.value, value: o.value, selected: text(q.id) === o.value }, o.label)),
          ],
        );

      return h(
        "form",
        {
          class: "ra-sq",
          "data-testid": "structured-question-form",
          novalidate: true,
          onSubmit: (e: Event) => {
            e.preventDefault();
            submit();
          },
        },
        [
          ...props.questions.map((q) => {
            if (q.type === "multi-choice") {
              return h("fieldset", { class: "ra-sq-group", key: q.id, "aria-describedby": describedBy(q) }, [
                h("legend", label(q)),
                ...(q.options ?? []).map((o) =>
                  h("label", { class: "ra-sq-check", key: o.value }, [
                    h("input", { type: "checkbox", checked: picked(q).includes(o.value), onChange: (e: Event) => toggle(q, o.value, e.target instanceof HTMLInputElement && e.target.checked) }),
                    h("span", [o.label, o.description ? h("span", { class: "ra-sq-desc" }, ` ${o.description}`) : null]),
                  ]),
                ),
                q.allowOther ? otherInput(q, labels.somethingElse) : null,
                errorLine(q),
              ]);
            }
            let control: VNode;
            if (q.type === "single-choice") {
              control = h(Fragment, [select(q, q.options ?? []), q.allowOther ? otherInput(q, labels.orSomethingElse) : null]);
            } else if (q.type === "boolean") {
              control = select(q, yesNo);
            } else if (q.type === "number") {
              control = h("input", {
                class: "ra-field ra-sq-field ra-mono",
                id: fid(q),
                type: "number",
                inputmode: "decimal",
                value: text(q.id),
                "aria-invalid": invalid(q),
                "aria-describedby": describedBy(q),
                onInput: (e: Event) => set(q.id, valueOf(e)),
              });
            } else {
              control = h("input", {
                class: "ra-field ra-sq-field",
                id: fid(q),
                type: "text",
                maxlength: q.maxLength,
                value: text(q.id),
                "aria-invalid": invalid(q),
                "aria-describedby": describedBy(q),
                onInput: (e: Event) => set(q.id, valueOf(e)),
              });
            }
            return h("div", { class: "ra-sq-group", key: q.id }, [h("label", { class: "ra-sq-lbl", for: fid(q) }, label(q)), control, errorLine(q)]);
          }),
          h("div", [h(RaButton, { type: "submit", variant: "primary", disabled: props.disabled }, () => labels.sendAnswers)]),
        ],
      );
    };
  },
});

/**
 * The reply controls for a `request_user_input` question, shaped by its kind: yes/no, options, form
 * fields, or free text (with a free-text escape beside yes/no and options). A structured ask (typed
 * `questions`) replaces the kind's own control with {@link QuestionForm}. The host sends the
 * answer: `send` carries the value, `invalid` a required form field left blank. Rules: ui-core
 * `replyControl`, `choiceOptions`, `formFields`, `formValue`, `questionsOf`.
 *
 * Customise with the `structured` slot (replaces the structured-question form; it receives
 * `questions` and `send`), plus `labels`. Hooks: `data-ra-question-reply`, `data-control`.
 */
export const QuestionReply = defineComponent({
  name: "RaQuestionReply",
  props: {
    /** `form` | `choice` | `confirmation`; anything else is free text. */
    kind: { type: String, required: true },
    schema: { type: ANY_VALUE, default: undefined },
    /** Typed questions of a structured ask; they replace the kind's own control and send an id-keyed map. */
    questions: { type: ANY_VALUE, default: undefined },
    labels: { type: Object as PropType<Partial<QuestionCardLabels> | undefined>, default: undefined },
  },
  emits: {
    /** The answer value; the caller sends it. */
    send: (_value: unknown) => true,
    /** A required form field was left blank. */
    invalid: (_message: string) => true,
  },
  setup(props, { emit, slots }) {
    const text = ref("");
    const draft = ref<Record<string, string | boolean>>({});

    return (): VNode => {
      const labels = { ...DEFAULT_QUESTION_LABELS, ...props.labels };
      const structured = questionsOf({ questions: props.questions, schema: props.schema });
      const control = replyControl({ kind: props.kind, schema: props.schema });
      const sendText = (): void => {
        const t = freeTextAnswer(text.value);
        if (t === undefined) return;
        text.value = "";
        emit("send", t);
      };
      const sendForm = (): void => {
        const { value, missing } = formValue(formFields(props.schema), draft.value);
        if (missing.length > 0) {
          emit("invalid", `${labels.fillIn} ${missing.join(", ")}`);
          return;
        }
        draft.value = {};
        emit("send", value);
      };

      const parts: (VNode | null)[] = [];
      if (structured.length > 0) {
        parts.push(
          slots.structured
            ? h(Fragment, slots.structured({ questions: structured, send: (a: Readonly<Record<string, StructuredAnswerValue>>) => emit("send", a) }))
            : h(QuestionForm, { questions: structured, labels: props.labels, onSend: (a: Readonly<Record<string, StructuredAnswerValue>>) => emit("send", a) }),
        );
      } else if (control === "confirmation") {
        parts.push(
          h("div", { class: "ra-acts" }, [
            h(RaButton, { variant: "primary", "data-action": "yes", onClick: () => emit("send", true) }, () => labels.yes),
            h(RaButton, { "data-action": "no", onClick: () => emit("send", false) }, () => labels.no),
          ]),
        );
      } else if (control === "choice") {
        parts.push(
          h(
            "div",
            { class: "ra-acts" },
            choiceOptions(props.schema).map((option) => h(RaButton, { key: option, "data-action": "option", "data-option": option, onClick: () => emit("send", option) }, () => option)),
          ),
        );
      } else if (control === "form") {
        parts.push(
          h(
            "form",
            {
              class: "ra-reply-form",
              onSubmit: (e: Event) => {
                e.preventDefault();
                sendForm();
              },
            },
            [
              ...formFields(props.schema).map((field) =>
                h("label", { class: "ra-reply-row", key: field.name }, [
                  h("span", { class: "ra-reply-lbl" }, `${field.label}${field.required ? " *" : ""}`),
                  field.type === "boolean"
                    ? h("input", {
                        type: "checkbox",
                        checked: draft.value[field.name] === true,
                        onChange: (e: Event) => (draft.value = { ...draft.value, [field.name]: e.target instanceof HTMLInputElement && e.target.checked }),
                      })
                    : h("input", {
                        type: field.type === "number" ? "number" : "text",
                        value: String(draft.value[field.name] ?? ""),
                        class: "ra-field ra-reply-input",
                        onInput: (e: Event) => (draft.value = { ...draft.value, [field.name]: valueOf(e) }),
                      }),
                ]),
              ),
              h("div", [h(RaButton, { type: "submit", variant: "primary" }, () => labels.send)]),
            ],
          ),
        );
      }
      if (structured.length === 0 && control !== "form") {
        parts.push(
          h(
            "form",
            {
              class: "ra-acts",
              onSubmit: (e: Event) => {
                e.preventDefault();
                sendText();
              },
            },
            [
              h("input", {
                type: "text",
                value: text.value,
                placeholder: control === "text" ? labels.textPlaceholder : labels.otherPlaceholder,
                "aria-label": labels.textLabel,
                class: "ra-field ra-reply-input",
                onInput: (e: Event) => (text.value = valueOf(e)),
              }),
              h(RaButton, { type: "submit", variant: "primary", disabled: text.value.trim() === "" }, () => labels.send),
            ],
          ),
        );
      }
      return h("div", { class: "ra-reply", "data-ra-question-reply": "", "data-control": structured.length > 0 ? "structured" : control }, parts);
    };
  },
});

/**
 * The human-in-the-loop prompt for a `request_user_input` question: the agent's question and a
 * reply control shaped by its kind (yes/no, options, form fields, free text, or a structured
 * form), then Dismiss. The card owns no request: the host sends the answer (`reply` event) and
 * passes `busy` and `error` back. Rules: ui-core `questionCardMode`, `cardDismissKind`.
 *
 * Dismiss is one of two things and the host picks which by the listener it attaches: `hide` only
 * takes the card off the screen (the question stays pending elsewhere), `dismiss` is a decision
 * the host sends (the card shows `busy="dismiss"` while it is on its way). With both, `dismiss`
 * wins. With neither there is no Dismiss button.
 *
 * Customise with slots: `header` (the status line), `prompt` (the question text), `reply` (the
 * whole reply control), `structured` (only the structured-question form), `actions` (the Dismiss
 * row), plus `labels`. Hooks: `data-ra-question`, `data-mode`, `data-action` on Dismiss,
 * `data-testid`.
 */
export const QuestionCard = defineComponent({
  name: "RaQuestionCard",
  props: {
    /** The question; `questions` holds the typed questions of a structured ask. */
    question: { type: Object as PropType<QuestionRequest & { readonly questions?: unknown }>, required: true },
    /** What is in flight: the reply controls are replaced by its status line. */
    busy: { type: String as PropType<QuestionBusy | undefined>, default: undefined },
    /** Why the last answer was refused, or a form field is missing. */
    error: { type: String, default: undefined },
    labels: { type: Object as PropType<Partial<QuestionCardLabels> | undefined>, default: undefined },
  },
  emits: {
    /** The person's answer (a value, or an id-keyed map for a structured ask). */
    reply: (_value: unknown) => true,
    /** A required form field was left blank. */
    invalid: (_message: string) => true,
    hide: () => true,
    dismiss: () => true,
  },
  setup(props, { emit, slots }) {
    const has = listenerPresence();
    return (): VNode => {
      const labels = { ...DEFAULT_QUESTION_LABELS, ...props.labels };
      const question = props.question;
      const mode = questionCardMode(props.busy);
      const dismissKind = cardDismissKind({
        onHide: has("hide") ? () => emit("hide") : undefined,
        onDismiss: has("dismiss") ? () => emit("dismiss") : undefined,
      });
      const dismiss = dismissKind === "dismiss" ? () => emit("dismiss") : dismissKind === "hide" ? () => emit("hide") : undefined;
      const send = (value: unknown): void => emit("reply", value);

      const children: (VNode | VNode[] | null | undefined)[] = [
        slots.header ? slots.header({ question, heading: labels.heading }) : h("p", { class: "ra-card-h" }, [h(RaStatus, { tone: "attention", label: labels.heading })]),
        slots.prompt ? slots.prompt({ question }) : h("p", { class: "ra-card-prompt" }, question.prompt),
      ];
      if (props.error) children.push(h("p", { class: "ra-card-err ra-err", role: "alert" }, props.error));
      if (mode === "busy") {
        children.push(h("p", { class: "ra-card-busy", "aria-live": "polite" }, [h(RaStatus, { tone: "running", label: props.busy === "reply" ? labels.busyReply : labels.busyDismiss })]));
      } else {
        // A follow-up question keeps the same run: keyed on the interaction so it starts from a clean box.
        children.push(
          slots.reply
            ? h(Fragment, { key: question.interactionId }, slots.reply({ question, send }))
            : h(
                QuestionReply,
                { key: question.interactionId, kind: question.kind, schema: question.schema, questions: question.questions, labels: props.labels, onSend: send, onInvalid: (m: string) => emit("invalid", m) },
                slots.structured ? { structured: slots.structured } : undefined,
              ),
        );
        if (slots.actions) children.push(slots.actions({ dismiss }));
        else if (dismiss || labels.note) {
          children.push(
            h("div", { class: "ra-acts" }, [
              dismiss ? h(RaButton, { variant: "ghost", "data-action": dismissKind, onClick: () => dismiss() }, () => labels.dismiss) : null,
              labels.note ? h("span", { class: "ra-card-note" }, labels.note) : null,
            ]),
          );
        }
      }
      return h(
        "div",
        { class: "ra-card", "data-ra-question": "", "data-mode": mode, "data-testid": "question-card", "data-run-id": question.runId, "data-interaction-id": question.interactionId },
        children,
      );
    };
  },
});
