<script lang="ts">
  /**
   * The run's context size per model call as stacked bars (one per main call, each slice a
   * section) against the model's window line. Dumb: it draws a `ContextTimeline`
   * (`lib/context-attribution.ts`) and reports which bar was picked. Bars are keyboard
   * reachable buttons; the caption names the picked call and its largest contributor.
   * Without a window the bars are absolute tokens.
   */
  import type { ContextTimeline } from "$lib/context-attribution.js";
  import { SECTION_COLOR, barLayout, formatShare, formatTokens, windowLineY } from "$lib/context-chart.js";

  interface Props {
    timeline: ContextTimeline;
    selectedId: number | null;
    onselect: (callId: number) => void;
  }
  const { timeline, selectedId, onselect }: Props = $props();

  const W = 300;
  const H = 90;
  const bars = $derived(barLayout(timeline, W, H));
  const lineY = $derived(windowLineY(timeline, H));
  const picked = $derived(timeline.points.find((p) => p.callId === selectedId));
  const caption = $derived.by((): string => {
    if (!picked) return "";
    const a = picked.attribution;
    const win = a.windowShare !== undefined ? `, ${formatShare(a.windowShare)} of the window` : "";
    const top = a.top ? `. Largest: ${a.top.label.toLowerCase()} (${formatShare(a.top.share)})` : "";
    return `Iteration ${picked.iteration}: ${formatTokens(a.used)} tokens${win}${top}`;
  });
</script>

<figure class="fig" data-testid="context-timeline">
  <svg viewBox="0 0 {W} {H + 4}" role="group" aria-label="Context size per model call" preserveAspectRatio="none" class="plot">
    {#if lineY !== undefined}
      <line x1="0" x2={W} y1={lineY + 0.5} y2={lineY + 0.5} stroke="var(--cortex-text-3)" stroke-dasharray="3 3" stroke-width="1" vector-effect="non-scaling-stroke" />
    {/if}
    {#each bars as b (b.callId)}
      {@const p = timeline.points.find((x) => x.callId === b.callId)}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <g
        role="button" tabindex="0" class="bar" class:sel={b.callId === selectedId}
        aria-pressed={b.callId === selectedId}
        aria-label="Iteration {p?.iteration ?? 0}: {formatTokens(p?.attribution.used ?? 0)} tokens{p?.attribution.top ? `, largest ${p.attribution.top.label.toLowerCase()}` : ''}"
        onclick={() => onselect(b.callId)}
        onkeydown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onselect(b.callId); } }}
      >
        <rect x={b.x - 2} y="0" width={b.w + 4} height={H} fill="transparent" />
        {#each b.segments as s (s.id)}
          <rect x={b.x} y={s.y} width={b.w} height={Math.max(0.5, s.h)} fill={SECTION_COLOR[s.id]} />
        {/each}
        {#if b.callId === selectedId}
          <rect x={b.x - 1.5} y={b.top - 1.5} width={b.w + 3} height={H - b.top + 3} fill="none" stroke="var(--cortex-text)" stroke-width="1" vector-effect="non-scaling-stroke" />
        {/if}
      </g>
    {/each}
  </svg>
  <div class="axis">
    <span>iteration {timeline.points[0]?.iteration ?? ""}</span>
    <span class="win">{timeline.window !== undefined ? `dashed line: ${formatTokens(timeline.window)} token window` : "window size unknown: absolute tokens"}</span>
    <span>iteration {timeline.points.at(-1)?.iteration ?? ""}</span>
  </div>
  <figcaption class="cap" aria-live="polite">{caption}</figcaption>
</figure>

<style>
  .fig { margin: 0; display: grid; gap: 4px; min-width: 0; }
  .plot { width: 100%; height: 96px; display: block; overflow: visible; }
  .bar { cursor: pointer; outline: none; }
  .bar:focus-visible rect:first-child { stroke: var(--cortex-focus); stroke-width: 2; }
  .bar:hover rect:not(:first-child) { opacity: 0.85; }
  .axis { display: flex; justify-content: space-between; gap: 8px; font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .win { font-family: var(--cortex-font-ui); text-align: center; }
  .cap { min-height: 1.4em; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
</style>
