/**
 * Drop-in React blocks built on `@reactive-agents/ui-core` view models, the same set as
 * `@reactive-agents/svelte/components`. Import the stylesheet once
 * (`@reactive-agents/react/styles.css`) and map the documented `--ra-*` variables to your theme.
 * The blocks own no store and make no request: hosts pass state and callbacks. Svelte snippets are
 * render props (functions) here, `class` is `className`, and `onclick`-style callbacks are
 * camelCase (`onClick`, `onSelect`); every other prop name, label and `data-ra-*` hook is the same.
 * Markdown lives on its own subpath (`@reactive-agents/react/markdown`) because it needs optional
 * peers.
 */
export { IconRegistryProvider, RaIcon, useIconRegistry, type IconRegistryProviderProps, type RaIconProps } from "./icons.js";
export { RaButton, type RaButtonProps } from "./RaButton.js";
export { RaStatus, type RaStatusProps } from "./RaStatus.js";
export { ControlButton, type ControlButtonProps } from "./ControlButton.js";
export { ContinueStopped, type ContinueStoppedProps } from "./ContinueStopped.js";
export { Tooltip, useTooltip, type TooltipProps, type TooltipActionParam, type TooltipOptions } from "./Tooltip.js";
export { VirtualList, type VirtualListHandle, type VirtualListProps } from "./VirtualList.js";
export { Toaster, ToasterProvider, createToaster, useToaster, useToasts, type ToasterProps, type ToasterProviderProps, type ToasterStore } from "./Toaster.js";
export { ComposerNotice, type ComposerNoticeProps } from "./ComposerNotice.js";
export { Composer, type ComposerProps } from "./Composer.js";
export { useComposerState } from "../hooks/use-composer.js";
export { SlashMenu, type SlashMenuProps } from "./SlashMenu.js";
export { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard.js";
export { ApprovalParams, type ApprovalParamsProps } from "./ApprovalParams.js";
export { QuestionCard, type QuestionCardProps } from "./QuestionCard.js";
export { QuestionReply, type QuestionReplyProps } from "./QuestionReply.js";
export { QuestionForm, type QuestionFormProps } from "./QuestionForm.js";
export { ConfigSection, type ConfigSectionProps } from "./ConfigSection.js";
export { FieldRow, type FieldRowProps } from "./FieldRow.js";
export { ListField, type ListFieldItem, type ListFieldProps } from "./ListField.js";
export { ContextGauge, type ContextGaugeProps } from "./ContextGauge.js";
export { ContextChart, type ContextChartProps } from "./ContextChart.js";
export { ContextAttribution, type ContextAttributionProps } from "./ContextAttribution.js";
export { ContextFindings, type ContextFindingsProps } from "./ContextFindings.js";
export { ReceiptCard, type ReceiptCardProps } from "./ReceiptCard.js";
// Shared with the other bindings: the label defaults, the icon registry and the context colours live in ui-core.
export {
  CONTEXT_SERIES_VAR,
  DEFAULT_APPROVAL_LABELS,
  DEFAULT_COMPOSER_LABELS,
  DEFAULT_CONTEXT_LABELS,
  DEFAULT_LIST_FIELD_LABELS,
  DEFAULT_QUESTION_LABELS,
  DEFAULT_RECEIPT_LABELS,
  RA_DEFAULT_ICONS,
  contextSeriesColor,
  fillLabel,
  iconMarkup,
  type ApprovalCardLabels,
  type ComposerLabels,
  type ContextLabels,
  type IconRegistry,
  type ListFieldLabels,
  type QuestionCardLabels,
  type ReceiptCardLabels,
  type ReceiptSignatureState,
} from "@reactive-agents/ui-core";
