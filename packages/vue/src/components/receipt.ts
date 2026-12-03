/**
 * `ReceiptCard`: the receipt of a run, drawn from the ui-core view model (`receiptViewOf`). The
 * block makes no request and checks no signature; the host passes the receipt and, when it
 * verified it, the result.
 */
import { defineComponent, h, onBeforeUnmount, ref, type PropType, type VNode } from "vue";
import { DEFAULT_RECEIPT_LABELS, countLabelParts, receiptViewOf, type ReceiptCardLabels, type ReceiptRow, type ReceiptSignatureState } from "@reactive-agents/ui-core";
import { RaButton } from "./primitives.js";
import { listenerPresence } from "./utils.js";

/** A prop that takes any value (a receipt as the host has it): every runtime type passes Vue's check. */
const ANY_VALUE: PropType<unknown> = [Object, Array, String, Number, Boolean];

/** How long the copy button reads "Copied" (the same as the Svelte card). */
const COPIED_MS = 1600;

const rowList = (rows: readonly ReceiptRow[]): VNode =>
  h(
    "dl",
    { class: "ra-receipt-rows" },
    rows.map((row) =>
      h("div", { key: row.id, class: "ra-receipt-row", "data-row": row.id, "data-tone": row.tone }, [
        h("dt", row.label),
        h("dd", [h("span", { class: row.mono ? "ra-receipt-mono" : undefined }, row.value), row.detail ? h("span", { class: "ra-receipt-detail" }, row.detail) : null]),
      ]),
    ),
  );

/**
 * The receipt of a run: graded evidence about how the answer was produced. Shows the verdict
 * (which grades the run's evidence trail, never whether the answer is true), the verifier's
 * verdict or that it did not run, how the run ended, the tools used, declared deliverables,
 * each harness intervention, recovered tool effects, provenance, the signature state, and a
 * copy action for the raw JSON. A run with no receipt shows an empty state.
 *
 * The card makes no request and checks no signature: pass the receipt (`AgentResult.receipt`,
 * `StreamCompleted.receipt`, or a stored copy) and, when you verified it, the result as
 * `signature`. A signed receipt without that reads "Signed, not checked". Every rule comes from
 * ui-core (`receiptViewOf`).
 *
 * Events: `copy(json)`. A host that listens for it replaces the clipboard write of the copy action
 * (the Svelte and React `onCopy` prop); with no listener the card writes the raw JSON to the
 * clipboard itself. Customise with `labels` (headings and button text) and `class`. Hooks:
 * `data-ra-receipt`, `data-state`, `data-verdict`, `data-signature`, `data-tone` on graded lines,
 * `data-action="copy"`, `data-testid`.
 */
/** A count label with its number in the mono style (ui-core `countLabelParts`). */
function countLabel(template: string, count: number): (string | VNode)[] {
  const parts = countLabelParts(template, count);
  return [parts.before, h("span", { class: "ra-receipt-mono" }, parts.count), parts.after];
}

export const ReceiptCard = defineComponent({
  name: "RaReceiptCard",
  props: {
    /** The receipt, or `null` / `undefined` when the run has none. */
    receipt: { type: ANY_VALUE, default: undefined },
    /** The result of checking the signature (the runtime's `verifyReceipt`, or a server's answer). */
    signature: { type: String as PropType<ReceiptSignatureState | undefined>, default: undefined },
    /** The copy at hand had a secret value removed by its keeper: a signed one then cannot match its signature, and the card says so. */
    redacted: { type: Boolean, default: false },
    /** Why there is no receipt, in the host's words (shown in the empty state). */
    noneReason: { type: String, default: undefined },
    labels: { type: Object as PropType<Partial<ReceiptCardLabels> | undefined>, default: undefined },
  },
  emits: {
    /** The copy action, with the raw JSON. Listening replaces the clipboard write. */
    copy: (json: string) => typeof json === "string",
  },
  setup(props, { emit }) {
    const hasListener = listenerPresence();
    const copied = ref(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    onBeforeUnmount(() => clearTimeout(timer));

    const copy = async (json: string): Promise<void> => {
      if (hasListener("copy")) emit("copy", json);
      else {
        try {
          await navigator.clipboard.writeText(json);
        } catch {
          // No clipboard (insecure origin, denied permission): the raw JSON is on the card to select.
          return;
        }
      }
      copied.value = true;
      clearTimeout(timer);
      timer = setTimeout(() => (copied.value = false), COPIED_MS);
    };

    return (): VNode => {
      const labels = { ...DEFAULT_RECEIPT_LABELS, ...props.labels };
      const view = receiptViewOf(props.receipt, {
        ...(props.signature !== undefined ? { signature: props.signature } : {}),
        ...(props.redacted ? { redacted: true } : {}),
        ...(props.noneReason !== undefined ? { noneReason: props.noneReason } : {}),
      });

      if (view.state !== "present") {
        return h("div", { class: "ra-receipt", "data-ra-receipt": "", "data-state": view.state, "data-testid": "receipt-card" }, [
          h("p", { class: "ra-receipt-h" }, labels.heading),
          h("p", { class: "ra-receipt-empty-title" }, view.title),
          h("p", { class: "ra-receipt-detail" }, view.detail),
        ]);
      }

      const { verdict, tools, signature } = view;
      const iterationOf = (iteration: number | undefined): VNode | null =>
        iteration !== undefined ? h("span", { class: "ra-receipt-detail" }, `${labels.iteration} ${iteration}`) : null;

      return h(
        "div",
        {
          class: "ra-receipt",
          "data-ra-receipt": "",
          "data-state": "present",
          "data-verdict": verdict.value,
          "data-signature": signature.state,
          "data-testid": "receipt-card",
        },
        [
          h("header", { class: "ra-receipt-head" }, [
            h("div", [h("p", { class: "ra-receipt-h" }, labels.heading), h("p", { class: "ra-receipt-sub" }, labels.sub)]),
            h("span", { class: "ra-receipt-verdict", "data-tone": verdict.tone, "data-testid": "receipt-verdict" }, [
              h("span", { class: "ra-receipt-dot", "aria-hidden": "true" }),
              verdict.label,
            ]),
          ]),
          h("p", { class: "ra-receipt-meaning", "data-testid": "receipt-meaning" }, verdict.meaning),
          verdict.confidencePct !== undefined
            ? h("p", { class: "ra-receipt-conf" }, [
                `${labels.confidence} `,
                h("span", { class: "ra-receipt-mono" }, `${verdict.confidencePct}%`),
                " ",
                h("span", { class: "ra-receipt-detail" }, `${labels.confidenceOf}${verdict.method ? ` (${verdict.method})` : ""}`),
              ])
            : null,

          rowList(view.rows),

          h("section", { "data-section": "tools" }, [
            h("p", { class: "ra-receipt-legend" }, [
              labels.tools,
              tools.ok !== undefined && tools.failed !== undefined
                ? h("span", { class: "ra-receipt-detail" }, [
                    ...countLabel(labels.callsOk, tools.ok),
                    ", ",
                    ...countLabel(labels.callsFailed, tools.failed),
                  ])
                : null,
            ]),
            tools.used.length > 0
              ? h(
                  "ul",
                  { class: "ra-receipt-chips" },
                  tools.used.map((tool) => h("li", { key: tool, class: "ra-receipt-mono" }, tool)),
                )
              : h("p", { class: "ra-receipt-detail" }, labels.noTools),
          ]),

          view.deliverables.length > 0
            ? h("section", { "data-section": "deliverables" }, [
                h("p", { class: "ra-receipt-legend" }, labels.deliverables),
                h(
                  "ul",
                  { class: "ra-receipt-items" },
                  view.deliverables.map((d, i) =>
                    h("li", { key: i, "data-tone": d.produced ? "ok" : "warn", "data-produced": String(d.produced) }, [
                      h("span", { class: "ra-receipt-mark" }, d.produced ? labels.produced : labels.missing),
                      h("span", { class: "ra-receipt-mono" }, d.spec),
                    ]),
                  ),
                ),
              ])
            : null,

          view.interventions.length > 0
            ? h("section", { "data-section": "interventions" }, [
                h("p", { class: "ra-receipt-legend" }, [`${labels.interventions} `, h("span", { class: "ra-receipt-mono" }, String(view.interventions.length))]),
                h(
                  "ul",
                  { class: "ra-receipt-items" },
                  view.interventions.map((it) =>
                    h("li", { key: it.id, class: "ra-receipt-stack" }, [
                      h("span", [
                        h("span", { class: "ra-receipt-mono" }, it.actor),
                        it.authorityClass ? h("span", { class: "ra-receipt-tag" }, it.authorityClass) : null,
                        iterationOf(it.iteration),
                      ]),
                      it.whatChanged ? h("span", it.whatChanged) : null,
                      it.evidence ? h("span", { class: "ra-receipt-detail" }, `${labels.evidence}: ${it.evidence}`) : null,
                    ]),
                  ),
                ),
              ])
            : null,

          view.effects.length > 0
            ? h("section", { "data-section": "effects" }, [
                h("p", { class: "ra-receipt-legend" }, labels.effects),
                h(
                  "ul",
                  { class: "ra-receipt-items" },
                  view.effects.map((e) =>
                    h("li", { key: e.id, class: "ra-receipt-stack" }, [
                      h("span", [h("span", { class: "ra-receipt-mono" }, e.toolName), " ", h("span", { class: "ra-receipt-tag" }, e.status), iterationOf(e.iteration)]),
                      e.meaning ? h("span", { class: "ra-receipt-detail" }, e.meaning) : null,
                    ]),
                  ),
                ),
              ])
            : null,

          view.provenance.length > 0 ? h("section", { "data-section": "provenance" }, [h("p", { class: "ra-receipt-legend" }, labels.provenance), rowList(view.provenance)]) : null,

          h("section", { "data-section": "signature" }, [
            h("p", { class: "ra-receipt-legend" }, labels.signature),
            h("p", { class: "ra-receipt-sig", "data-tone": signature.tone, "data-testid": "receipt-signature" }, [
              h("span", { class: "ra-receipt-dot", "aria-hidden": "true" }),
              signature.alg ? `${signature.label} ` : signature.label,
              signature.alg ? h("span", { class: "ra-receipt-mono" }, signature.alg) : null,
            ]),
            h("p", { class: "ra-receipt-detail" }, signature.detail),
          ]),

          h("p", { class: "ra-receipt-foot", "data-testid": "receipt-footnote" }, view.footnote),

          h("div", { class: "ra-receipt-acts" }, [
            h(RaButton, { variant: "ghost", "data-action": "copy", onClick: () => void copy(view.rawJson) }, () => (copied.value ? labels.copied : labels.copy)),
            h("span", { class: "ra-sr-only", "aria-live": "polite" }, copied.value ? labels.copied : ""),
          ]),
          h("details", { class: "ra-receipt-raw" }, [h("summary", labels.showRaw), h("pre", { class: "ra-receipt-mono", "data-testid": "receipt-raw" }, view.rawJson)]),
        ],
      );
    };
  },
});
