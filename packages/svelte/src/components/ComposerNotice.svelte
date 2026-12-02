<script lang="ts">
  /**
   * A slim notice strip for the composer: one message, an optional action button (Restore, Undo),
   * and a dismiss button. Feed it a `notice` from `createComposerNotice()` (`@reactive-agents/ui-core`);
   * it renders nothing while the notice is empty. Place it where the composer is (the consumer decides
   * how it attaches, for example absolutely above the text box via `class`), so feedback about the
   * composer never lands in the global toast stack where it could cover Send. Announced politely
   * (`role="status"`); the action is a real button, reachable by keyboard. The strip fades in (no motion
   * under reduced motion).
   *
   * Customize: `--ra-*` variables; `class`; `dismissLabel`; the `icons` registry; `data-ra-composer-notice`
   * and `data-ra-notice-action` hooks.
   */
  import { untrack } from "svelte";
  import type { ComposerNoticeState, ComposerNoticeStore } from "@reactive-agents/ui-core";
  import RaButton from "./RaButton.svelte";
  import RaIcon from "./RaIcon.svelte";
  import type { IconRegistry } from "./icons.js";

  interface Props {
    /** The notice to render. */
    notice: ComposerNoticeStore;
    /** Accessible name of the dismiss button. */
    dismissLabel?: string;
    /** Registry that wins over the one in context. */
    icons?: IconRegistry | undefined;
    class?: string;
  }
  const { notice, dismissLabel = "Dismiss", icons, class: className = "" }: Props = $props();

  // Seeded from the current notice so a server render (where effects do not run) shows it too.
  let current = $state.raw<ComposerNoticeState | null>(untrack(() => notice.get()));
  $effect(() => notice.subscribe((next) => (current = next)));
</script>

{#if current}
  <div class="ra-notice {className}" role="status" data-ra-composer-notice>
    <span class="ra-notice-msg">{current.message}</span>
    {#if current.action}
      {@const id = current.id}
      <RaButton variant="primary" data-ra-notice-action onclick={() => notice.runAction(id)}>{current.action.label}</RaButton>
    {/if}
    <button type="button" class="ra-notice-x" aria-label={dismissLabel} onclick={() => notice.dismiss(current?.id)}>
      <RaIcon name="x" size={14} {icons} />
    </button>
  </div>
{/if}

<style>
  .ra-notice {
    display: flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    min-height: 36px;
    padding: 4px 6px 4px 12px;
    border: 1px solid var(--ra-border-strong);
    border-radius: var(--ra-radius);
    background: var(--ra-surface-pop, var(--ra-surface));
    box-shadow: var(--ra-shadow-pop, none);
    color: var(--ra-fg);
    font-family: var(--ra-font);
    font-size: var(--ra-text-xs);
    animation: ra-notice-in 150ms ease-out;
  }
  .ra-notice-msg { flex: 1; min-width: 0; overflow-wrap: anywhere; line-height: 1.4; }
  .ra-notice-x {
    flex: none;
    display: inline-flex;
    padding: 4px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--ra-fg-subtle);
    cursor: pointer;
  }
  .ra-notice-x:hover { color: var(--ra-fg); }
  .ra-notice-x:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 2px; }
  @keyframes ra-notice-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ra-notice { animation: none; }
  }
</style>
