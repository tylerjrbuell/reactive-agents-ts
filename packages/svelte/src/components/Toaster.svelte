<script lang="ts">
  /**
   * The toast stack: fixed to the bottom corner (or the top, with `vertical="top"`), newest last. Pass a `toaster` (from
   * `createToaster()`) or share one through `setToaster`; with neither it renders nothing. Each
   * toast shows an icon for its kind, a title, an optional message and link, optional action
   * buttons, and a dismiss button. Errors and warnings are announced assertively (`role="alert"`),
   * the rest politely (`role="status"`). Toasts time out by their own `durationMs`; hovering or
   * focusing the stack pauses every countdown. At most `toaster.maxVisible` (3) timed toasts show at
   * once; later ones wait for a free slot. Sticky toasts (no timeout) and errors always show at once. At 640px or narrower the stack spans the width with 16px margins, and
   * it keeps clear of the safe-area inset. A toast slides in and out (no motion under reduced motion).
   *
   * Customize: `--ra-*` variables (`--ra-surface-pop`, `--ra-shadow-pop`, `--ra-z-toast`, the
   * outcome colours); `class`; `bottom` (px, to lift the stack over a bottom bar); `vertical` and `top`; `side`; the
   * `icon` snippet (per toast) or the `item` snippet (replaces the whole card); `data-ra-toaster`,
   * `data-ra-toast` and `data-kind` hooks.
   */
  import { untrack, type Snippet } from "svelte";
  import { createPauseGate, visibleToasts, type Toast, type ToastButton } from "@reactive-agents/ui-core";
  import { fly } from "svelte/transition";
  import RaButton from "./RaButton.svelte";
  import RaIcon from "./RaIcon.svelte";
  import { getToaster, type ToasterStore } from "./toast.js";
  import type { IconRegistry } from "./icons.js";

  interface Props {
    /** The toaster to render; defaults to the one in context. */
    toaster?: ToasterStore | undefined;
    /** Distance from the viewport bottom, px (default 24). */
    bottom?: number;
    /** Which corner (default right). */
    side?: "left" | "right";
    /** Pin the stack to the bottom (default) or the top edge. */
    vertical?: "top" | "bottom";
    /** Distance from the viewport top, px, when `vertical` is `top` (default 16; use the header height to sit below it). */
    top?: number;
    /** Accessible name of the dismiss button. */
    dismissLabel?: string;
    /** Registry that wins over the one in context. */
    icons?: IconRegistry | undefined;
    class?: string;
    /** Replaces the kind icon of one toast. */
    icon?: Snippet<[Toast]>;
    /** Replaces the whole card of one toast; `dismiss` removes it. */
    item?: Snippet<[Toast, { dismiss: () => void }]>;
  }
  const { toaster: given, bottom = 24, side = "right", vertical = "bottom", top = 16, dismissLabel = "Dismiss", icons, class: className = "", icon, item }: Props = $props();

  const inherited = getToaster();
  const toaster = $derived(given ?? inherited);

  // Seeded from the current stack so a server render (where effects do not run) shows it too.
  let toasts = $state.raw<readonly Toast[]>(
    untrack(() => {
      const t = given ?? inherited;
      return t ? visibleToasts(t.get(), t.maxVisible) : [];
    }),
  );
  $effect(() => {
    const t = toaster;
    if (!t) {
      toasts = [];
      return;
    }
    return t.subscribe((next) => {
      toasts = visibleToasts(next, t.maxVisible);
    });
  });

  // Hovering or focusing the stack holds every countdown; leaving it continues them.
  const gate = $derived(toaster ? createPauseGate(toaster) : undefined);
  const holdIfLeaving = (e: FocusEvent | MouseEvent, source: "hover" | "focus") => {
    const to = e.relatedTarget;
    if (to instanceof Node && (e.currentTarget as HTMLElement).contains(to)) return;
    gate?.set(source, false);
  };

  // Exit: slide out and fade; none under reduced motion.
  const exit = (node: Element) => {
    const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    return fly(node, { x: side === "left" ? -12 : 12, duration: reduce ? 0 : 150 });
  };

  let busyId = $state<string | null>(null);

  async function runButton(t: Toast, b: ToastButton) {
    busyId = t.id;
    try {
      await b.onClick();
      if (b.closeOnClick !== false) toaster?.remove(t.id);
    } finally {
      busyId = null;
    }
  }

  const KIND_ICON: Record<Toast["kind"], string> = {
    success: "check-circle",
    error: "alert-circle",
    warning: "alert",
    info: "info",
    connection: "bolt",
  };
  const BUTTON_VARIANT = { primary: "primary", danger: "danger", ghost: "default" } as const;
  const roleOf = (t: Toast): "alert" | "status" => (t.kind === "error" || t.kind === "warning" ? "alert" : "status");
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="ra-toaster {className}"
  data-ra-toaster
  data-side={side}
  data-vertical={vertical}
  style:bottom={vertical === "bottom" ? `${bottom}px` : undefined}
  style:top={vertical === "top" ? `${top}px` : undefined}
  aria-live="polite"
  onmouseenter={() => gate?.set("hover", true)}
  onmouseleave={(e) => holdIfLeaving(e, "hover")}
  onfocusin={() => gate?.set("focus", true)}
  onfocusout={(e) => holdIfLeaving(e, "focus")}
>
  {#each toasts as t (t.id)}
    {#if item}
      {@render item(t, { dismiss: () => toaster?.remove(t.id) })}
    {:else}
      <div class="ra-toast" role={roleOf(t)} data-ra-toast data-kind={t.kind} out:exit|global>
        <span class="ra-toast-icon">
          {#if icon}{@render icon(t)}{:else}<RaIcon name={KIND_ICON[t.kind]} size={16} {icons} />{/if}
        </span>
        <div class="ra-toast-body">
          <div class="ra-toast-title">{t.title}</div>
          {#if t.message}<p class="ra-toast-message">{t.message}</p>{/if}
          {#if t.action}
            <a class="ra-toast-link" href={t.action.href} onclick={() => toaster?.remove(t.id)}>{t.action.label}</a>
          {/if}
          {#if t.buttons && t.buttons.length > 0}
            <div class="ra-toast-buttons">
              {#each t.buttons as b (b.label)}
                <RaButton variant={BUTTON_VARIANT[b.variant ?? "ghost"]} disabled={busyId === t.id} onclick={() => runButton(t, b)}>{b.label}</RaButton>
              {/each}
            </div>
          {/if}
        </div>
        <button type="button" class="ra-toast-x" aria-label={dismissLabel} onclick={() => toaster?.remove(t.id)}>
          <RaIcon name="x" size={14} {icons} />
        </button>
      </div>
    {/if}
  {/each}
</div>

<style>
  .ra-toaster {
    position: fixed;
    z-index: var(--ra-z-toast, 50);
    display: flex;
    flex-direction: column;
    gap: 8px;
    pointer-events: none;
    /* Keeps clear of a phone's home indicator; `bottom` (inline) is the offset above it. */
    margin-bottom: env(safe-area-inset-bottom, 0px);
  }
  /* A top stack keeps clear of a notch or status bar instead of the home indicator. */
  .ra-toaster[data-vertical="top"] { margin-bottom: 0; margin-top: env(safe-area-inset-top, 0px); }
  .ra-toaster[data-side="right"] { right: max(24px, env(safe-area-inset-right, 0px)); }
  .ra-toaster[data-side="left"] { left: max(24px, env(safe-area-inset-left, 0px)); }
  /* Narrow screens: the stack spans the width with 16px margins. */
  @media (max-width: 640px) {
    .ra-toaster[data-side="right"],
    .ra-toaster[data-side="left"] {
      left: max(16px, env(safe-area-inset-left, 0px));
      right: max(16px, env(safe-area-inset-right, 0px));
    }
    .ra-toast { box-sizing: border-box; min-width: 0; max-width: none; width: 100%; }
  }
  .ra-toast {
    --kind: var(--ra-accent);
    pointer-events: auto;
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-width: 280px;
    max-width: 360px;
    overflow: hidden;
    padding: 16px 16px 16px 20px;
    border: 1px solid color-mix(in srgb, var(--kind) 40%, transparent);
    border-radius: calc(var(--ra-radius) + 2px);
    background: var(--ra-surface-pop, var(--ra-surface));
    box-shadow: var(--ra-shadow-pop, none);
    color: var(--ra-fg);
    font-family: var(--ra-font);
    animation: ra-toast-in 200ms ease-out;
  }
  /* The kind's accent bar on the leading edge. */
  .ra-toast::before {
    content: "";
    position: absolute;
    inset: 0 auto 0 0;
    width: 4px;
    background: var(--kind);
    opacity: 0.8;
  }
  .ra-toast[data-kind="success"] { --kind: var(--ra-ok); }
  .ra-toast[data-kind="error"] { --kind: var(--ra-bad); }
  .ra-toast[data-kind="warning"] { --kind: var(--ra-warn); }
  .ra-toast-icon { flex: none; margin-top: 2px; color: var(--kind); display: inline-flex; }
  .ra-toast-body { flex: 1; min-width: 0; }
  .ra-toast-title { font-size: var(--ra-text-sm); font-weight: 600; }
  .ra-toast-message {
    margin: 2px 0 0;
    color: var(--ra-fg-muted);
    font-size: var(--ra-text-xs);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .ra-toast-link {
    display: inline-block;
    margin-top: 6px;
    color: var(--kind);
    font-size: var(--ra-text-xs);
    font-weight: 500;
    text-decoration: none;
  }
  .ra-toast-link:hover { text-decoration: underline; }
  .ra-toast-buttons { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .ra-toast-x {
    flex: none;
    display: inline-flex;
    padding: 2px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--ra-fg-subtle);
    cursor: pointer;
  }
  .ra-toast-x:hover { color: var(--ra-fg); }
  .ra-toast-x:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 2px; }
  @keyframes ra-toast-in {
    from { opacity: 0; transform: translateX(12px); }
    to { opacity: 1; transform: translateX(0); }
  }
  @media (prefers-reduced-motion: reduce) {
    .ra-toast { animation: none; }
  }
</style>
