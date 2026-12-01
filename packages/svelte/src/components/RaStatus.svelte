<script lang="ts">
  /**
   * A dot plus a label for a run or turn state (the shared ui-core `StatusTone` vocabulary).
   * The label always says the state, so colour is never the only cue. `running` pulses; the dot
   * holds still under reduced motion.
   */
  import type { StatusTone } from "@reactive-agents/ui-core";

  interface Props {
    tone: StatusTone;
    label: string;
    class?: string;
  }

  const { tone, label, class: className = "" }: Props = $props();
</script>

<span class="ra-status {className}" data-ra-status data-tone={tone}>
  <span class="dot" aria-hidden="true"></span>
  <span>{label}</span>
</span>

<style>
  .ra-status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--ra-text-xs);
    font-weight: 500;
    color: var(--ra-fg-muted);
  }
  .dot { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--ra-fg-subtle); }
  [data-tone="running"] { color: var(--ra-accent); }
  [data-tone="running"] .dot {
    background: var(--ra-signal);
    box-shadow: 0 0 0 3px var(--ra-accent-tint);
    animation: ra-pulse 1.6s ease-out infinite;
  }
  [data-tone="done"] { color: var(--ra-ok); }
  [data-tone="done"] .dot { background: var(--ra-ok); }
  [data-tone="failed"] { color: var(--ra-bad); }
  [data-tone="failed"] .dot { background: var(--ra-bad); }
  [data-tone="attention"] { color: var(--ra-warn); }
  [data-tone="attention"] .dot { background: var(--ra-warn); }
  @keyframes ra-pulse { 50% { box-shadow: 0 0 0 5px transparent; } }
  @media (prefers-reduced-motion: reduce) { [data-tone="running"] .dot { animation: none; } }
</style>
