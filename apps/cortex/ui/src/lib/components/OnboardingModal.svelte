<script lang="ts">
  /**
   * 5-step interactive first-run Onboarding walkthrough (Bench design tokens).
   * Supports Back / Next / Skip, clickable progress dots, Escape close,
   * and final CTAs ("Start a Chat" / "Done"). Never stacks with What's New.
   */
  import { onMount, tick } from "svelte";
  import { ONBOARDING_STEPS, clampOnboardingStep } from "$lib/first-run.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import NeuralMark from "$lib/components/kit/NeuralMark.svelte";

  interface Props {
    /** Called when the user finishes ("Done"), skips, presses Escape, or clicks the scrim. */
    onComplete: () => void;
    /** Called when the user clicks "Start a Chat" on the final step. */
    onStartChat: () => void;
  }

  let { onComplete, onStartChat }: Props = $props();

  let stepIndex = $state(0);
  let panelEl = $state<HTMLDivElement>();

  const total = ONBOARDING_STEPS.length;
  const step = $derived(ONBOARDING_STEPS[clampOnboardingStep(stepIndex, total)]!);
  const isFirst = $derived(stepIndex === 0);
  const isLast = $derived(stepIndex === total - 1);

  function goTo(index: number) {
    stepIndex = clampOnboardingStep(index, total);
  }

  function back() {
    goTo(stepIndex - 1);
  }

  function next() {
    if (isLast) {
      onComplete();
      return;
    }
    goTo(stepIndex + 1);
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onComplete();
    } else if (e.key === "ArrowRight" && !isLast) {
      e.preventDefault();
      next();
    } else if (e.key === "ArrowLeft" && !isFirst) {
      e.preventDefault();
      back();
    }
  }

  onMount(() => {
    void tick().then(() => panelEl?.focus());
  });
</script>

<svelte:window onkeydowncapture={onKeydown} />

<div
  class="ob-backdrop"
  data-testid="onboarding-modal"
  role="dialog"
  aria-modal="true"
  aria-labelledby="onboarding-title"
>
  <button
    type="button"
    class="ob-scrim"
    tabindex="-1"
    aria-label="Close onboarding walkthrough"
    onclick={onComplete}
  ></button>

  <div class="ob-panel" bind:this={panelEl} tabindex="-1">
    <header class="ob-head">
      <div class="ob-brand">
        <NeuralMark size={28} />
        <span class="ob-eyebrow" data-testid="onboarding-eyebrow">{step.eyebrow}</span>
      </div>
      <Button variant="ghost" size="sm" onclick={onComplete} data-testid="onboarding-skip">
        Skip
      </Button>
    </header>

    <div class="ob-body">
      <div class="ob-hero-icon" aria-hidden="true">
        <Icon name={step.icon} size="lg" />
      </div>

      <h2 id="onboarding-title" class="ob-title" data-testid="onboarding-title">{step.title}</h2>
      <p class="ob-copy">{step.body}</p>

      <ul class="ob-list">
        {#each step.highlights as item (item)}
          <li class="ob-item">
            <span class="ob-check" aria-hidden="true"><Icon name="check" size="sm" /></span>
            <span>{item}</span>
          </li>
        {/each}
      </ul>
    </div>

    <footer class="ob-foot">
      <div class="ob-dots" role="tablist" aria-label="Onboarding steps">
        {#each ONBOARDING_STEPS as s, i (s.id)}
          <button
            type="button"
            class="ob-dot"
            class:active={i === stepIndex}
            class:done={i < stepIndex}
            role="tab"
            aria-selected={i === stepIndex}
            aria-label="Go to step {i + 1}: {s.title}"
            data-testid="onboarding-dot-{i}"
            onclick={() => goTo(i)}
          ></button>
        {/each}
      </div>

      <div class="ob-actions">
        {#if !isFirst}
          <Button variant="default" onclick={back} data-testid="onboarding-back">
            Back
          </Button>
        {/if}

        {#if isLast}
          <Button variant="default" onclick={onComplete} data-testid="onboarding-done">
            Done
          </Button>
          <Button variant="primary" icon="chat" onclick={onStartChat} data-testid="onboarding-start-chat">
            Start a Chat
          </Button>
        {:else}
          <Button variant="primary" onclick={next} data-testid="onboarding-next">
            Next
          </Button>
        {/if}
      </div>
    </footer>
  </div>
</div>

<style>
  .ob-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--cortex-z-modal);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    box-sizing: border-box;
  }
  .ob-scrim {
    position: absolute;
    inset: 0;
    border: 0;
    padding: 0;
    background: rgb(var(--cortex-canvas-rgb) / 0.72);
    backdrop-filter: blur(4px);
    cursor: default;
  }
  .ob-panel {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    width: min(560px, calc(100vw - 32px));
    max-height: min(600px, calc(100vh - 32px));
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    box-shadow: var(--cortex-shadow-pop);
    border: 1px solid var(--cortex-line-strong);
    outline: none;
    overflow: hidden;
    box-sizing: border-box;
    animation: ob-in var(--cortex-d-fast) var(--cortex-ease-out);
  }
  @keyframes ob-in {
    from { opacity: 0; transform: translateY(6px) scale(0.99); }
    to { opacity: 1; transform: none; }
  }
  .ob-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 20px;
    border-bottom: 1px solid var(--cortex-line);
    flex-shrink: 0;
  }
  .ob-brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .ob-eyebrow {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
  .ob-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 24px 24px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .ob-hero-icon {
    width: 44px;
    height: 44px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-accent-tint);
    color: var(--cortex-accent);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .ob-title {
    margin: 0;
    font-family: var(--cortex-font-ui);
    font-size: 20px;
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.25;
    color: var(--cortex-text);
  }
  .ob-copy {
    margin: 0;
    font-size: var(--cortex-t-sm);
    line-height: 1.6;
    color: var(--cortex-text-2);
  }
  .ob-list {
    margin: 4px 0 0;
    padding: 14px 16px;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 10px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    border: 1px solid var(--cortex-line);
  }
  .ob-item {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    font-size: var(--cortex-t-sm);
    line-height: 1.45;
    color: var(--cortex-text);
  }
  .ob-check {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-top: 2px;
    color: var(--cortex-ok);
    flex-shrink: 0;
  }
  .ob-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    padding: 14px 20px;
    border-top: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    flex-shrink: 0;
  }
  .ob-dots {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .ob-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    border: 0;
    padding: 0;
    background: var(--cortex-line-strong);
    cursor: pointer;
    transition: width var(--cortex-d-fast) var(--cortex-ease-out), background-color var(--cortex-d-fast) var(--cortex-ease-out);
  }
  .ob-dot.done {
    background: var(--cortex-accent);
    opacity: 0.55;
  }
  .ob-dot.active {
    width: 22px;
    background: var(--cortex-accent-fill);
  }
  .ob-dot:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }
  .ob-actions {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
  }
  @media (max-width: 640px) {
    .ob-body { padding: 18px 16px; }
    .ob-head, .ob-foot { padding: 12px 16px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ob-panel, .ob-dot { animation: none; transition: none; }
  }
  :global(html[data-motion="reduce"]) .ob-panel,
  :global(html[data-motion="reduce"]) .ob-dot {
    animation: none;
    transition: none;
  }
</style>
