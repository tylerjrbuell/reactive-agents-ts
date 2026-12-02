/**
 * Durable-run control blocks: `ControlButton` (Pause, Stop, Terminate of a live run) and
 * `ContinueStopped` (why a run did not finish and how to continue it). Both are views over
 * ui-core rules; the host owns the request.
 */
import { defineComponent, h, ref, type PropType, type VNode } from "vue";
import {
  continueBody,
  controlDisabled,
  controlIdleLabel,
  controlLabel,
  DEFAULT_EXTRA_ITERATIONS,
  MAX_EXTRA_ITERATIONS,
  resumeOfferOf,
  stopFacts,
  stopHeadline,
  stopKindChip,
  type ContinueBody,
  type ControlKind,
  type ResumeAction,
  type RunStopKind,
  type StopWire,
} from "@reactive-agents/ui-core";
import type { IconRegistry } from "./icons.js";
import { RaButton, RaIcon, RaStatus } from "./primitives.js";
import { listenerPresence } from "./utils.js";

/**
 * Pause, Stop or Terminate of a live run. The framework only honours a control at the run's next
 * step, so after a click the button must say so at once: it reads "Pausing…" / "Stopping…" /
 * "Terminating…", refuses a repeat click, and Terminate stays the way out (ui-core
 * `controlDisabled` holds the rules). Pass the run's pending control (`pending`, from ui-core
 * `beginControl` and friends) and a `click` listener; the component owns no state and makes no
 * request.
 *
 * Customise: `label` (idle text), `iconOnly` (idle shows only the icon; pending still shows the
 * text), `icon` (an icon id) or the `icon` slot (receives the id) or the `icons` registry, and the
 * `escalation` slot (rendered while this control is pending, for a "Terminate now" affordance).
 * Other attributes and the `click` listener go to the `<button>`. Hooks: `data-ra-control`,
 * `data-pending`.
 */
export const ControlButton = defineComponent({
  name: "RaControlButton",
  inheritAttrs: false,
  props: {
    /** Which control this button is. */
    kind: { type: String as PropType<ControlKind>, required: true },
    /** The run's pending control, or `null` / absent when none is in flight. */
    pending: { type: String as PropType<ControlKind | null | undefined>, default: null },
    /** Idle text; defaults to "Pause", "Stop" or "Terminate". */
    label: { type: String, default: undefined },
    /** Idle state shows only the icon (give it an `aria-label`). */
    iconOnly: { type: Boolean, default: false },
    /** Icon id shown while idle (pause and stop have one, terminate none). The pending icon is `clock`. */
    icon: { type: String, default: undefined },
    /** Registry that wins over the provided one. */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
    variant: { type: String as PropType<"default" | "primary" | "ghost" | "danger" | undefined>, default: undefined },
    size: { type: String as PropType<"sm" | "md">, default: "sm" },
    /** Turn the button off on top of the pending rules (for example, no run to control). */
    disabled: { type: Boolean, default: false },
  },
  setup(props, { attrs, slots }) {
    return (): VNode[] => {
      const isPending = props.pending === props.kind;
      const idleIcon = props.icon ?? (props.kind === "pause" ? "pause" : props.kind === "stop" ? "stop" : undefined);
      const iconId = isPending ? "clock" : idleIcon;
      const text = isPending ? controlLabel(props.kind) : (props.label ?? controlIdleLabel(props.kind));
      const showText = isPending || !props.iconOnly;
      const off = props.disabled || controlDisabled(props.kind, props.pending);
      const button = h(
        RaButton,
        {
          ...attrs,
          variant: props.variant ?? (props.kind === "terminate" ? "danger" : "default"),
          size: props.size,
          disabled: off,
          "aria-busy": isPending ? "true" : "false",
          "data-ra-control": props.kind,
          "data-pending": isPending ? "true" : undefined,
        },
        {
          default: () => [
            iconId ? (slots.icon ? slots.icon(iconId) : h(RaIcon, { name: iconId, icons: props.icons })) : null,
            showText ? text : null,
          ],
        },
      );
      return [button, ...(isPending && slots.escalation ? slots.escalation() : [])];
    };
  },
});

/**
 * Why a run did not finish and how to continue it: a chip from the stop's kind (paused or stopped
 * by you, loop guard, budget, timeout, error, interrupted), the reason in plain words, the tools
 * already done (they do not run again) and the rows left, then the actions that fit why it stopped
 * (Resume for a pause; Continue and Retry for a stop; Retry with Adjust, a note and extra
 * iterations, for a failure). The wording and the offer come from ui-core (`stopHeadline`,
 * `stopFacts`, `resumeOfferOf`, `continueBody`); the host owns the request.
 *
 * Events: `continue(body)` resumes the same run (the body carries a note and extra iterations only
 * from Adjust); `retry` runs the turn again. Without a `retry` listener the card offers the
 * same-run action only.
 *
 * Customise with slots: `header` (chip and headline), `actions` (the whole button row; receives
 * `offer`, `act` and `busy`), `icon` (the icon of a button, by id), plus `icons` (an icon
 * registry). Hooks: `data-ra-continue-stopped`, `data-action` on every button, `data-testid`.
 */
export const ContinueStopped = defineComponent({
  name: "RaContinueStopped",
  props: {
    /** Why the run is not finished (the stop's `kind`; `crash` when the framework wrote no stop). */
    kind: { type: String as PropType<RunStopKind>, required: true },
    /** What it had done and what was open; absent for a crash. */
    stop: { type: Object as PropType<StopWire | undefined>, default: undefined },
    /** A Resume / Continue is running: the buttons are replaced by its status and taps are ignored. */
    busy: { type: Boolean, default: false },
    /** Why the last Resume / Continue was refused, in the host's plain wording. */
    error: { type: String, default: undefined },
    /** Registry that wins over the provided one. */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
  },
  emits: {
    continue: (_body: ContinueBody) => true,
    retry: () => true,
  },
  setup(props, { emit, slots }) {
    const has = listenerPresence();
    const note = ref("");
    const extra = ref(String(DEFAULT_EXTRA_ITERATIONS));
    const inputError = ref<string | undefined>(undefined);
    const adjusting = ref(false);

    /** A button of the offer: Retry runs the turn again; Resume and Continue pick the same run up as is. */
    const act = (a: ResumeAction): void => {
      if (props.busy) return;
      if (a.id === "retry") emit("retry");
      else emit("continue", {});
    };
    const submit = (): void => {
      if (props.busy) return;
      const built = continueBody(note.value, extra.value);
      if (!built.ok) {
        inputError.value = built.error;
        return;
      }
      inputError.value = undefined;
      emit("continue", built.body);
    };
    const buttonIcon = (id: string) => (slots.icon ? slots.icon(id) : h(RaIcon, { name: id, icons: props.icons }));

    return (): VNode => {
      const facts = stopFacts(props.stop);
      const chip = stopKindChip(props.kind);
      const headline = stopHeadline(props.kind, props.stop);
      const offer = resumeOfferOf(props.kind, { canRetry: has("retry") });
      const shownError = inputError.value ?? props.error;
      const body: (VNode | VNode[] | null | undefined)[] = [
        slots.header
          ? slots.header({ chip, headline })
          : [h("p", { class: "ra-stop-h" }, [h(RaStatus, { tone: chip.tone, label: chip.label })]), h("p", { class: "ra-stop-why" }, headline)],
      ];
      if (facts.length > 0) {
        body.push(
          h(
            "dl",
            { class: "ra-stop-facts" },
            facts.flatMap((f) => [
              h("dt", f.label),
              f.list
                ? h("dd", [h("ul", { class: "ra-stop-left" }, f.items.map((item) => h("li", { key: item }, item)))])
                : h("dd", { class: f.mono ? "ra-mono" : undefined }, f.items.join(", ")),
            ]),
          ),
        );
      }
      if (props.busy) {
        body.push(h("p", { class: "ra-stop-busy", "aria-live": "polite" }, [h(RaStatus, { tone: "running", label: offer.busy })]));
      } else {
        body.push(
          slots.actions
            ? slots.actions({ offer, act, busy: props.busy })
            : h("div", { class: "ra-acts", "data-testid": "resume-actions" }, [
                h(RaButton, { variant: "primary", "data-action": offer.primary.id, onClick: () => act(offer.primary) }, () => [buttonIcon(offer.primary.icon), offer.primary.label]),
                ...offer.secondary.map((a) => h(RaButton, { key: a.id, variant: "ghost", "data-action": a.id, onClick: () => act(a) }, () => [buttonIcon(a.icon), a.label])),
                offer.adjust
                  ? h(RaButton, { variant: "ghost", "aria-expanded": adjusting.value ? "true" : "false", "data-action": "adjust", onClick: () => (adjusting.value = !adjusting.value) }, () => "Adjust")
                  : null,
              ]),
        );
        if (offer.adjust && adjusting.value) {
          body.push(
            h(
              "form",
              {
                class: "ra-stop-adjust",
                "data-testid": "resume-adjust",
                onSubmit: (e: Event) => {
                  e.preventDefault();
                  submit();
                },
              },
              [
                h("p", { class: "ra-stop-hint" }, offer.adjust.reason),
                h("input", {
                  type: "text",
                  value: note.value,
                  placeholder: "Tell the agent what to do differently (optional)",
                  "aria-label": "Note for the agent",
                  class: "ra-field ra-stop-note",
                  onInput: (e: Event) => (note.value = e.target instanceof HTMLInputElement ? e.target.value : note.value),
                }),
                h("label", { class: "ra-stop-steps" }, [
                  h("span", "More iterations"),
                  h("input", {
                    type: "text",
                    inputmode: "numeric",
                    value: extra.value,
                    "aria-label": "More iterations to allow",
                    class: "ra-field ra-mono ra-stop-num",
                    size: 3,
                    onInput: (e: Event) => (extra.value = e.target instanceof HTMLInputElement ? e.target.value : extra.value),
                  }),
                  h("span", `up to ${MAX_EXTRA_ITERATIONS}`),
                ]),
                h("div", [h(RaButton, { type: "submit", "data-action": "submit-adjust" }, () => [buttonIcon("play"), offer.adjust?.continueLabel])]),
              ],
            ),
          );
        }
        if (shownError) body.push(h("p", { class: "ra-stop-err ra-err", role: "alert" }, shownError));
      }
      return h("div", { class: "ra-stop", "data-ra-continue-stopped": "", "data-testid": "continue-stopped" }, body);
    };
  },
});
