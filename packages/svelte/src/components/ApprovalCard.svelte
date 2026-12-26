<script lang="ts">
  /**
   * The human-in-the-loop prompt for an approval gate: a run is paused on a tool call and the
   * person approves or denies it. Shows who wants to run which tool, its parameters (one row each,
   * with a full-text toggle), then Approve, Deny (which opens an optional reason) and Dismiss.
   * The card owns only its own UI state (the deny-reason row); the host performs the decision and
   * passes `busy`, `busyText` and `error` back. The rules come from ui-core (`approvalCardMode`,
   * `approvalArgRows`, `cardDismissKind`).
   *
   * Dismiss is one of two things and the host picks which by the callback it passes:
   * `onHide` only takes the card off the screen (the approval stays pending elsewhere), `onDismiss`
   * is a decision the host sends (the card shows `busy="dismiss"` while it is on its way). With
   * both, `onDismiss` wins. With neither there is no Dismiss button.
   *
   * Customise with snippets: `header` (the status line), `parameters` (the parameter block),
   * `actions` (the whole button row), `icon` (the icon of a button, by id), plus `labels` (every
   * string), `mask`, `icons` and `class`. Hooks: `data-ra-approval`, `data-ra-tool`, `data-mode`,
   * `data-action` on every button, `data-testid`.
   */
  import type { Snippet } from "svelte";
  import {
    approvalCardMode,
    approvalToneOf,
    cardDismissKind,
    denyReasonOf,
    type ApprovalDecision,
    type ApprovalRequest,
    type CardMode,
    type ParamMask,
  } from "@reactive-agents/ui-core";
  import ApprovalParams from "./ApprovalParams.svelte";
  import RaButton from "./RaButton.svelte";
  import RaIcon from "./RaIcon.svelte";
  import RaStatus from "./RaStatus.svelte";
  import { DEFAULT_APPROVAL_LABELS, type ApprovalCardLabels } from "@reactive-agents/ui-core";
  import type { IconRegistry } from "./icons.js";

  interface Props {
    /** The gated call. */
    approval: ApprovalRequest;
    /** Approve it. */
    onApprove: () => void;
    /** Deny it, with the person's reason (`undefined` when left blank). */
    onDeny: (reason: string | undefined) => void;
    /** Dismiss only hides the card; the approval stays pending. */
    onHide?: (() => void) | undefined;
    /** Dismiss is a decision the host sends. Wins over `onHide`. */
    onDismiss?: (() => void) | undefined;
    /** Deny and end the turn (clean 3rd action replacing duplicate Dismiss + Stop controls). */
    onStopTurn?: (() => void) | undefined;
    /** The decision in flight: the buttons are replaced by its status line. */
    busy?: ApprovalDecision | "dismiss" | undefined;
    /** The status line while `busy`, in the host's wording; defaults to the label for the verb. */
    busyText?: string | undefined;
    /** Why the last decision was refused. */
    error?: string | undefined;
    /** Redacts parameter text before it is shown (credential-shaped tokens). */
    mask?: ParamMask | undefined;
    /** Start with the full parameters shown. */
    expanded?: boolean;
    labels?: Partial<ApprovalCardLabels>;
    /** Registry that wins over the one in context. */
    icons?: IconRegistry | undefined;
    class?: string;
    /** Replaces the status line at the top. */
    header?: Snippet<[{ readonly approval: ApprovalRequest; readonly heading: string }]>;
    /** Replaces the parameter block. */
    parameters?: Snippet<[{ readonly approval: ApprovalRequest }]>;
    /** Replaces the button row; call the functions for the verbs. */
    actions?: Snippet<
      [{ readonly mode: CardMode; readonly approve: () => void; readonly deny: (reason?: string) => void; readonly dismiss: (() => void) | undefined; readonly busy: boolean }]
    >;
    /** Replaces the icon of a button: receives the icon id. */
    icon?: Snippet<[string]>;
  }

  const {
    approval,
    onApprove,
    onDeny,
    onHide,
    onDismiss,
    onStopTurn,
    busy,
    busyText,
    error,
    mask,
    expanded = false,
    labels: labelsProp,
    icons,
    class: className = "",
    header,
    parameters,
    actions,
    icon,
  }: Props = $props();

  const labels = $derived({ ...DEFAULT_APPROVAL_LABELS, ...labelsProp });
  let denying = $state(false);
  let reason = $state("");
  const mode = $derived(approvalCardMode({ busy, denying }));
  const tone = $derived(
    approval.effect !== undefined || approval.pauseReasonKind !== undefined
      ? approvalToneOf(approval)
      : undefined,
  );
  const dismissKind = $derived(cardDismissKind({ onHide, onDismiss }));
  const dismiss = $derived(dismissKind === "dismiss" ? onDismiss : dismissKind === "hide" ? onHide : undefined);
  const busyLine = $derived(busyText ?? (busy === "approve" ? labels.busyApprove : busy === "deny" ? labels.busyDeny : labels.busyDismiss));

  function submitDeny(): void {
    // The row and the typed reason stay until the host removes the card: a refused denial keeps both.
    onDeny(denyReasonOf(reason));
  }
</script>

{#snippet buttonIcon(id: string)}
  {#if icon}{@render icon(id)}{:else}<RaIcon name={id} {icons} />{/if}
{/snippet}

<div
  class="card {className}"
  data-ra-approval
  data-ra-tool={approval.toolName}
  data-tone={tone}
  data-mode={mode}
  data-testid="approval-card"
  data-run-id={approval.runId}
  data-gate-id={approval.gateId}
>
  {#if header}
    {@render header({ approval, heading: labels.heading })}
  {:else}
    <p class="h"><RaStatus tone="attention" label={labels.heading} /></p>
  {/if}
  <p class="what" data-ra-approval-text>
    {#if approval.subAgent}<span class="who" data-testid="approval-sub-agent">{approval.subAgent}</span> {labels.subAgentWants}{:else}{labels.agentWants}{/if}
    <span class="tool">{approval.toolName}</span>.{#if labels.detail}{' '}{labels.detail}{/if}
  </p>
  {#if parameters}
    {@render parameters({ approval })}
  {:else}
    <ApprovalParams args={approval.args} open={expanded} {mask} labels={labels} />
  {/if}
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  {#if mode === "busy"}
    <p class="busy" aria-live="polite"><RaStatus tone="running" label={busyLine} /></p>
  {:else if actions}
    {@render actions({ mode, approve: onApprove, deny: (r) => onDeny(r), dismiss, busy: false })}
  {:else if mode === "deny-reason"}
    <form class="acts" data-testid="approval-deny-form" onsubmit={(e) => { e.preventDefault(); submitDeny(); }}>
      <input type="text" bind:value={reason} placeholder={labels.reasonPlaceholder} aria-label={labels.reasonLabel} class="field reason" />
      <RaButton type="submit" variant="danger" data-action="deny-confirm">{labels.deny}</RaButton>
      <RaButton variant="ghost" data-action="back" onclick={() => (denying = false)}>{labels.back}</RaButton>
    </form>
  {:else}
    <div class="acts" data-testid="approval-actions">
      <RaButton variant="primary" data-action="approve" onclick={() => onApprove()}>{@render buttonIcon("check")}{labels.approve}</RaButton>
      <RaButton variant="danger" data-action="deny" onclick={() => (denying = true)}>{labels.deny}</RaButton>
      {#if onStopTurn}<RaButton variant="ghost" data-action="stop-turn" onclick={() => onStopTurn()}>Stop turn</RaButton>{:else if dismiss}<RaButton variant="ghost" data-action={dismissKind} onclick={() => dismiss?.()}>{labels.dismiss}</RaButton>{/if}
      {#if labels.note}<span class="note">{labels.note}</span>{/if}
    </div>
  {/if}
</div>

<style>
  .card {
    position: relative;
    display: grid;
    gap: 8px;
    padding-left: 20px;
    max-width: var(--ra-measure);
    font-family: var(--ra-font);
    font-size: var(--ra-text-sm);
  }
  .card::before {
    content: "";
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 2px;
    border-radius: 2px;
    background: var(--ra-card-rail, var(--ra-warn));
  }
  .card[data-tone="calm"]::before {
    background: var(--ra-card-rail-calm, var(--ra-accent, #6366f1));
  }
  .card[data-tone="warn"]::before {
    background: var(--ra-card-rail-warn, var(--ra-warn, #f59e0b));
  }
  .card[data-tone="danger"]::before {
    background: var(--ra-card-rail-danger, var(--ra-bad, #ef4444));
  }
  .h, .what, .busy, .err { margin: 0; }
  .what { color: var(--ra-fg); }
  .who { font-weight: 600; color: var(--ra-accent); }
  .tool { font-family: var(--ra-font-mono); font-size: var(--ra-text-xs); color: var(--ra-card-tool, var(--ra-fg-muted)); }
  .err { color: var(--ra-bad); overflow-wrap: anywhere; }
  .acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .field {
    border: 1px solid var(--ra-border-strong);
    border-radius: var(--ra-radius);
    background: var(--ra-surface);
    color: var(--ra-fg);
    font: inherit;
    padding: 0 8px;
  }
  .field:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 1px; }
  .reason { flex: 1; min-width: 12rem; height: 28px; box-sizing: border-box; }
  .note { font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); }
</style>
