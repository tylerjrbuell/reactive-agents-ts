/**
 * Drop-in Vue components built on `@reactive-agents/ui-core` view models, the same block set as
 * `@reactive-agents/svelte/components`. Import the stylesheet once
 * (`@reactive-agents/vue/styles.css`) and map the documented `--ra-*` variables to your theme. The
 * components own no store and make no request: hosts pass state and listen for events (props down,
 * emits up; the Svelte snippets are slots). They are plain `defineComponent` render functions, so
 * this subpath needs no SFC compiler, and the package root stays free of them.
 */
export { RaButton, RaIcon, RaStatus } from "./primitives.js";
export { ContinueStopped, ControlButton } from "./run-control.js";
export { Composer, type ComposerHighlight } from "./Composer.js";
export { SlashMenu, type SlashMenuHeader } from "./SlashMenu.js";
export { DEFAULT_COMPOSER_LABELS, type ComposerLabels } from "@reactive-agents/ui-core";
export { ApprovalCard, ApprovalParams, QuestionCard, QuestionForm, QuestionReply } from "./cards.js";
export { ConfigSection, FieldRow, ListField } from "./config.js";
export {
  DEFAULT_APPROVAL_LABELS,
  DEFAULT_LIST_FIELD_LABELS,
  DEFAULT_QUESTION_LABELS,
  type ApprovalCardLabels,
  type ListFieldLabels,
  type QuestionCardLabels,
} from "@reactive-agents/ui-core";
export { Tooltip, withTooltip } from "./Tooltip.js";
export { vTooltip } from "./tooltip-directive.js";
export type { TooltipActionParam, TooltipOptions } from "@reactive-agents/ui-core";
export { VirtualList, Toaster, createToaster, provideToaster, useToaster, type ToasterStore, type VirtualListItem } from "./overlays.js";
export { ComposerNotice } from "./composer-notice.js";
export { ContextAttribution, ContextChart, ContextFindings, ContextGauge } from "./context.js";
export { CONTEXT_SERIES_VAR, contextSeriesColor, DEFAULT_CONTEXT_LABELS, fillLabel, type ContextLabels } from "@reactive-agents/ui-core";
// The receipt card itself is Svelte-only in 0.20.0; its label defaults are shared now so the React and Vue cards can reuse them.
export { DEFAULT_RECEIPT_LABELS, type ReceiptCardLabels, type ReceiptSignatureState } from "@reactive-agents/ui-core";
export { provideIconRegistry, useIconRegistry } from "./icons.js";
export { RA_DEFAULT_ICONS, iconMarkup, type IconRegistry } from "@reactive-agents/ui-core";
