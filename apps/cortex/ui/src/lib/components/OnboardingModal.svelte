<script lang="ts">
  /**
   * 6-step interactive spotlight UI tour (pure Svelte 5 + SVG `<mask>` cutout).
   * Highlights live `[data-tour="..."]` elements with a dimmed backdrop, glowing
   * ring, live resize/scroll/ResizeObserver tracking, and a viewport-clamped
   * popover card. Falls back to a centered card if a target is missing or zero-rect.
   */
  import { onMount, tick } from "svelte";
  import { ONBOARDING_STEPS, clampOnboardingStep } from "$lib/first-run.js";
  import {
    computeSpotlightRect,
    computeTourCardPosition,
    isValidTargetRect,
    type TourCardPosition,
    type TourRect,
    type TourViewport,
  } from "$lib/tour-position.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import NeuralMark from "$lib/components/kit/NeuralMark.svelte";

  interface Props {
    /** Called when the user finishes ("Done"), skips, presses Escape, or clicks the scrim. */
    onComplete: () => void;
    /** Called when the user clicks "Start a Chat" on the final step. */
    onStartChat: () => void;
  }

  const SPOTLIGHT_PADDING = 6;
  const CARD_GAP = 14;
  const VIEWPORT_MARGIN = 12;
  const FALLBACK_CARD_SIZE = { width: 360, height: 260 };

  let { onComplete, onStartChat }: Props = $props();

  let stepIndex = $state(0);
  let panelEl = $state<HTMLDivElement>();
  let targetRect = $state<TourRect | null>(null);
  let viewport = $state<TourViewport>({ width: 1280, height: 800 });
  let cardSize = $state<{ width: number; height: number }>(FALLBACK_CARD_SIZE);

  const total = ONBOARDING_STEPS.length;
  const step = $derived(ONBOARDING_STEPS[clampOnboardingStep(stepIndex, total)]!);
  const isFirst = $derived(stepIndex === 0);
  const isLast = $derived(stepIndex === total - 1);

  const hasSpotlight = $derived(isValidTargetRect(targetRect));
  const spotlightRect = $derived(
    hasSpotlight && targetRect
      ? computeSpotlightRect(targetRect, viewport, SPOTLIGHT_PADDING)
      : null,
  );
  const cardPos: TourCardPosition = $derived(
    computeTourCardPosition(hasSpotlight ? targetRect : null, cardSize, viewport, {
      padding: SPOTLIGHT_PADDING,
      gap: CARD_GAP,
      margin: VIEWPORT_MARGIN,
      preferred: step.placement,
    }),
  );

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

  function measureViewport() {
    if (typeof window === "undefined") return;
    viewport = { width: window.innerWidth, height: window.innerHeight };
  }

  function measureTarget(): Element | null {
    if (typeof document === "undefined" || !step.selector) {
      targetRect = null;
      return null;
    }
    const el = document.querySelector(step.selector);
    if (!el) {
      targetRect = null;
      return null;
    }
    const r = el.getBoundingClientRect();
    const candidate: TourRect = {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
    };
    targetRect = isValidTargetRect(candidate) ? candidate : null;
    return el;
  }

  function measureCard() {
    if (!panelEl) return;
    const r = panelEl.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      if (w !== cardSize.width || h !== cardSize.height) {
        cardSize = { width: w, height: h };
      }
    }
  }

  function recomputeAll() {
    measureViewport();
    measureTarget();
    measureCard();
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

  $effect(() => {
    // Re-run whenever step changes so spotlight & observer lock onto the new target.
    const _currentStep = step.id;
    void _currentStep;

    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;
    let rafId: number | null = null;

    const scheduleMeasure = () => {
      if (disposed || rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (disposed) return;
        recomputeAll();
      });
    };

    const syncNow = () => {
      measureViewport();
      const targetEl = measureTarget();
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver?.disconnect();
        resizeObserver = new ResizeObserver(scheduleMeasure);
        if (targetEl) resizeObserver.observe(targetEl);
        if (panelEl) resizeObserver.observe(panelEl);
        if (document.documentElement) resizeObserver.observe(document.documentElement);
      }
      measureCard();
    };

    syncNow();
    void tick().then(() => {
      if (disposed) return;
      syncNow();
    });

    window.addEventListener("resize", scheduleMeasure);
    window.addEventListener("scroll", scheduleMeasure, true);

    return () => {
      disposed = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      window.removeEventListener("scroll", scheduleMeasure, true);
    };
  });

  onMount(() => {
    void tick().then(() => {
      recomputeAll();
      panelEl?.focus();
    });
  });
</script>

<svelte:window onkeydowncapture={onKeydown} />

<div
  class="ob-root"
  data-testid="onboarding-modal"
  data-tour-active={step.id}
  data-tour-placement={cardPos.placement}
  role="dialog"
  aria-modal="true"
  aria-labelledby="onboarding-title"
>
  <svg
    class="ob-mask-svg"
    width={viewport.width}
    height={viewport.height}
    viewBox="0 0 {viewport.width} {viewport.height}"
    aria-hidden="true"
  >
    <defs>
      <mask id="cortex-tour-spotlight-mask">
        <rect x="0" y="0" width={viewport.width} height={viewport.height} fill="white" />
        {#if spotlightRect}
          <rect
            x={spotlightRect.left}
            y={spotlightRect.top}
            width={spotlightRect.width}
            height={spotlightRect.height}
            rx="10"
            ry="10"
            fill="black"
            class="ob-mask-cutout"
          />
        {/if}
      </mask>
    </defs>
    <rect
      x="0"
      y="0"
      width={viewport.width}
      height={viewport.height}
      class="ob-mask-backdrop"
      mask="url(#cortex-tour-spotlight-mask)"
    />
  </svg>

  <button
    type="button"
    class="ob-scrim-hit"
    tabindex="-1"
    aria-label="Close onboarding walkthrough"
    onclick={onComplete}
  ></button>

  {#if spotlightRect}
    <div
      class="ob-spotlight-ring"
      data-testid="onboarding-spotlight-ring"
      aria-hidden="true"
      style="left: {spotlightRect.left}px; top: {spotlightRect.top}px; width: {spotlightRect.width}px; height: {spotlightRect.height}px;"
    ></div>
  {/if}

  <div
    class="ob-panel"
    class:is-centered={cardPos.placement === "center"}
    bind:this={panelEl}
    tabindex="-1"
    style="left: {cardPos.left}px; top: {cardPos.top}px;"
  >
    <header class="ob-head">
      <div class="ob-brand">
        <NeuralMark size={22} />
        <span class="ob-eyebrow" data-testid="onboarding-eyebrow">{step.eyebrow}</span>
        <span class="ob-counter" data-testid="onboarding-step-counter">{stepIndex + 1} / {total}</span>
      </div>
      <Button variant="ghost" size="sm" onclick={onComplete} data-testid="onboarding-skip">
        Skip
      </Button>
    </header>

    <div class="ob-body">
      <div class="ob-title-row">
        <div class="ob-hero-icon" aria-hidden="true">
          <Icon name={step.icon} size="md" />
        </div>
        <h2 id="onboarding-title" class="ob-title" data-testid="onboarding-title">{step.title}</h2>
      </div>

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
          <Button variant="default" size="sm" onclick={back} data-testid="onboarding-back">
            Back
          </Button>
        {/if}

        {#if isLast}
          <Button variant="default" size="sm" onclick={onComplete} data-testid="onboarding-done">
            Done
          </Button>
          <Button variant="primary" size="sm" icon="chat" onclick={onStartChat} data-testid="onboarding-start-chat">
            Start a Chat
          </Button>
        {:else}
          <Button variant="primary" size="sm" onclick={next} data-testid="onboarding-next">
            Next
          </Button>
        {/if}
      </div>
    </footer>
  </div>
</div>

<style>
  .ob-root {
    position: fixed;
    inset: 0;
    z-index: var(--cortex-z-modal);
    pointer-events: none;
  }
  .ob-mask-svg {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    pointer-events: none;
  }
  .ob-mask-backdrop {
    fill: rgb(var(--cortex-canvas-rgb) / 0.72);
  }
  .ob-mask-cutout {
    transition:
      x 220ms var(--cortex-ease-out),
      y 220ms var(--cortex-ease-out),
      width 220ms var(--cortex-ease-out),
      height 220ms var(--cortex-ease-out);
  }
  .ob-scrim-hit {
    position: fixed;
    inset: 0;
    border: 0;
    padding: 0;
    background: transparent;
    cursor: default;
    pointer-events: auto;
  }
  .ob-spotlight-ring {
    position: fixed;
    pointer-events: none;
    border-radius: 10px;
    border: 2px solid var(--cortex-accent);
    box-shadow:
      0 0 0 4px var(--cortex-accent-tint),
      0 0 24px color-mix(in srgb, var(--cortex-accent) 28%, transparent);
    box-sizing: border-box;
    transition:
      left 220ms var(--cortex-ease-out),
      top 220ms var(--cortex-ease-out),
      width 220ms var(--cortex-ease-out),
      height 220ms var(--cortex-ease-out);
  }
  .ob-panel {
    position: fixed;
    z-index: 2;
    pointer-events: auto;
    display: flex;
    flex-direction: column;
    width: min(360px, calc(100vw - 24px));
    max-height: calc(100vh - 24px);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    box-shadow: var(--cortex-shadow-pop);
    border: 1px solid var(--cortex-line-strong);
    outline: none;
    overflow: hidden;
    box-sizing: border-box;
    transition:
      left 220ms var(--cortex-ease-out),
      top 220ms var(--cortex-ease-out);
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
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--cortex-line);
    flex-shrink: 0;
  }
  .ob-brand {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .ob-eyebrow {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    white-space: nowrap;
  }
  .ob-counter {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-3);
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--cortex-surface-2);
    border: 1px solid var(--cortex-line);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .ob-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 16px 16px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .ob-title-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .ob-hero-icon {
    width: 32px;
    height: 32px;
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
    font-size: 16px;
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.25;
    color: var(--cortex-text);
  }
  .ob-copy {
    margin: 0;
    font-size: var(--cortex-t-sm);
    line-height: 1.5;
    color: var(--cortex-text-2);
  }
  .ob-list {
    margin: 2px 0 0;
    padding: 10px 12px;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 7px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    border: 1px solid var(--cortex-line);
  }
  .ob-item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: var(--cortex-t-xs);
    line-height: 1.45;
    color: var(--cortex-text);
  }
  .ob-check {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-top: 1px;
    color: var(--cortex-ok);
    flex-shrink: 0;
  }
  .ob-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px 14px;
    border-top: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    flex-shrink: 0;
  }
  .ob-dots {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .ob-dot {
    width: 7px;
    height: 7px;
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
    width: 18px;
    background: var(--cortex-accent-fill);
  }
  .ob-dot:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }
  .ob-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }
  @media (prefers-reduced-motion: reduce) {
    .ob-panel, .ob-dot, .ob-spotlight-ring, .ob-mask-cutout { animation: none; transition: none; }
  }
  :global(html[data-motion="reduce"]) .ob-panel,
  :global(html[data-motion="reduce"]) .ob-dot,
  :global(html[data-motion="reduce"]) .ob-spotlight-ring,
  :global(html[data-motion="reduce"]) .ob-mask-cutout {
    animation: none;
    transition: none;
  }
</style>
