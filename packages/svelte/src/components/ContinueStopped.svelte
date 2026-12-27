<script lang="ts">
  /**
   * Why a run did not finish and how to continue it: a chip from the stop's kind (paused or
   * stopped by you, loop guard, budget, timeout, error, interrupted), the reason in plain words,
   * the tools already done (they do not run again) and the rows left, then the actions that fit
   * why it stopped (Resume for a pause; Continue and Retry for a stop; Retry with Adjust, a note
   * and extra iterations, for a failure). The wording and the offer come from ui-core
   * (`stopHeadline`, `stopFacts`, `resumeOfferOf`, `continueBody`); the host owns the request.
   *
   * Callbacks: `onContinue(body)` resumes the same run (the body carries a note and extra
   * iterations only from Adjust); `onRetry` runs the turn again. Without `onRetry` the card offers
   * the same-run action only.
   *
   * Customise with snippets: `header` (chip and headline), `actions` (the whole button row), `icon`
   * (the icon of a button, by id), plus `icons` (an icon registry) and `class`. Hooks:
   * `data-ra-continue-stopped`, `data-action` on every button, `data-testid`.
   */
  import type { Snippet } from "svelte";
  import {
    continueBody,
    DEFAULT_EXTRA_ITERATIONS,
    MAX_EXTRA_ITERATIONS,
    resumeOfferOf,
    stopFacts,
    stopHeadline,
    stopKindChip,
    type ChipView,
    type ContinueBody,
    type ResumeAction,
    type ResumeOffer,
    type RunStopKind,
    type StopWire,
  } from "@reactive-agents/ui-core";
  import RaButton from "./RaButton.svelte";
  import RaIcon from "./RaIcon.svelte";
  import RaStatus from "./RaStatus.svelte";
  import type { IconRegistry } from "./icons.js";

  interface Props {
    /** Why the run is not finished (the stop's `kind`; `crash` when the framework wrote no stop). */
    kind: RunStopKind;
    /** What it had done and what was open; absent for a crash. */
    stop?: StopWire | undefined;
    /** A Resume / Continue is running: the buttons are replaced by its status and taps are ignored. */
    busy?: boolean;
    /** Why the last Resume / Continue was refused, in the host's plain wording. */
    error?: string | undefined;
    /** Resume or Continue the same run. */
    onContinue: (body: ContinueBody) => void;
    /** Run the turn again. Absent when the host cannot. */
    onRetry?: (() => void) | undefined;
    /** Compact context then retry the turn (offered when context sits >= 70% of input budget). */
    onCompactRetry?: (() => void) | undefined;
    /** Registry that wins over the one in context. */
    icons?: IconRegistry | undefined;
    class?: string;
    /** Replaces the chip and headline. */
    header?: Snippet<[{ readonly chip: ChipView; readonly headline: string }]>;
    /** Replaces the button row; call `act(action)` for a button of the offer. */
    actions?: Snippet<[{ readonly offer: ResumeOffer; readonly act: (a: ResumeAction) => void; readonly busy: boolean }]>;
    /** Replaces the icon of a button: receives the icon id. */
    icon?: Snippet<[string]>;
  }

  const { kind, stop, busy = false, error, onContinue, onRetry, onCompactRetry, icons, class: className = "", header, actions, icon }: Props = $props();

  let note = $state("");
  let extra = $state(String(DEFAULT_EXTRA_ITERATIONS));
  let inputError = $state<string | undefined>(undefined);
  let adjusting = $state(false);
  const facts = $derived(stopFacts(stop));
  const chip = $derived(stopKindChip(kind));
  const headline = $derived(stopHeadline(kind, stop));
  const offer = $derived(resumeOfferOf(kind, { canRetry: onRetry !== undefined }));

  /** A button of the offer: Retry runs the turn again; Resume and Continue pick the same run up as is. */
  function act(a: ResumeAction): void {
    if (busy) return;
    if (a.id === "retry") onRetry?.();
    else onContinue({});
  }

  function submit(): void {
    if (busy) return;
    const built = continueBody(note, extra);
    if (!built.ok) {
      inputError = built.error;
      return;
    }
    inputError = undefined;
    onContinue(built.body);
  }
</script>

{#snippet buttonIcon(id: string)}
  {#if icon}{@render icon(id)}{:else}<RaIcon name={id} {icons} />{/if}
{/snippet}

<div class="stop {className}" data-ra-continue-stopped data-testid="continue-stopped">
  {#if header}
    {@render header({ chip, headline })}
  {:else}
    <p class="h"><RaStatus tone={chip.tone} label={chip.label} /></p>
    <p class="why">{headline}</p>
  {/if}
  {#if facts.length > 0}
    <dl class="facts">
      {#each facts as f (f.label)}
        <dt>{f.label}</dt>
        {#if f.list}
          <dd><ul class="left">{#each f.items as item (item)}<li>{item}</li>{/each}</ul></dd>
        {:else}
          <dd class:mono={f.mono}>{f.items.join(", ")}</dd>
        {/if}
      {/each}
    </dl>
  {/if}
  {#if busy}
    <p class="busy" aria-live="polite"><RaStatus tone="running" label={offer.busy} /></p>
  {:else}
    {#if actions}
      {@render actions({ offer, act, busy })}
    {:else}
      <div class="acts" data-testid="resume-actions">
        <RaButton variant="primary" data-action={offer.primary.id} onclick={() => act(offer.primary)}>{@render buttonIcon(offer.primary.icon)}{offer.primary.label}</RaButton>
        {#each offer.secondary as a (a.id)}
          <RaButton variant="ghost" data-action={a.id} onclick={() => act(a)}>{@render buttonIcon(a.icon)}{a.label}</RaButton>
        {/each}
        {#if onCompactRetry}
          <RaButton variant="ghost" data-action="compact-retry" data-testid="compact-retry-btn" onclick={() => { if (!busy) onCompactRetry(); }}>{@render buttonIcon("compress")}Compact &amp; Retry</RaButton>
        {/if}
        {#if offer.adjust}
          <RaButton variant="ghost" aria-expanded={adjusting} data-action="adjust" onclick={() => (adjusting = !adjusting)}>Adjust</RaButton>
        {/if}
      </div>
    {/if}
    {#if offer.adjust && adjusting}
      <form class="adjust" data-testid="resume-adjust" onsubmit={(e) => { e.preventDefault(); submit(); }}>
        <p class="hint">{offer.adjust.reason}</p>
        <input type="text" bind:value={note} placeholder="Tell the agent what to do differently (optional)" aria-label="Note for the agent" class="field note" />
        <label class="steps">
          <span>More iterations</span>
          <input type="text" inputmode="numeric" bind:value={extra} aria-label="More iterations to allow" class="field mono num" size="3" />
          <span>up to {MAX_EXTRA_ITERATIONS}</span>
        </label>
        <div><RaButton type="submit" data-action="submit-adjust">{@render buttonIcon("play")}{offer.adjust.continueLabel}</RaButton></div>
      </form>
    {/if}
    {#if inputError ?? error}<p class="err" role="alert">{inputError ?? error}</p>{/if}
  {/if}
</div>

<style>
  .stop { display: grid; gap: 8px; max-width: var(--ra-measure); font-family: var(--ra-font); font-size: var(--ra-text-sm); }
  .h, .why, .busy, .hint, .err { margin: 0; }
  .why { color: var(--ra-fg); }
  .facts { display: grid; grid-template-columns: auto 1fr; gap: 2px 12px; margin: 0; font-size: var(--ra-text-xs); }
  dt { color: var(--ra-fg-subtle); }
  dd { margin: 0; min-width: 0; overflow-wrap: anywhere; color: var(--ra-fg); }
  dd.mono { font-family: var(--ra-font-mono); }
  .left { margin: 0; padding-left: 16px; display: grid; gap: 2px; }
  .acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .adjust { display: grid; gap: 8px; padding: 10px 12px; border-radius: var(--ra-radius); background: var(--ra-surface-raised); }
  .field {
    border: 1px solid var(--ra-border-strong);
    border-radius: var(--ra-radius);
    background: var(--ra-surface);
    color: var(--ra-fg);
    font: inherit;
    padding: 0 8px;
  }
  .field:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 1px; }
  .adjust .note { width: 100%; height: 28px; box-sizing: border-box; }
  .mono { font-family: var(--ra-font-mono); }
  .steps { display: inline-flex; align-items: center; gap: 6px; color: var(--ra-fg-subtle); font-size: var(--ra-text-xs); }
  .num { width: 4.5rem; height: 28px; text-align: right; }
  .hint { font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); }
  .err { color: var(--ra-bad); overflow-wrap: anywhere; }
</style>
