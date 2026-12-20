<script lang="ts">
  /**
   * Queued messages card above the to-do dock: messages typed while a turn runs wait here and go out
   * automatically on the next available turn. Each steerable message carries a "Steer" button to
   * inject immediately into the running turn; active steering messages show their live status
   * ("Queued" → "Applied at iteration N") in the same card.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { chipLabel, type QueuedTurnItem, type SteerChip } from "$lib/chat-steering.js";

  interface Props {
    /** Messages waiting for the next available turn. */
    queued: readonly QueuedTurnItem[];
    /** Steering messages already sent to the running turn (waiting for iteration boundary or applied). */
    chips: readonly SteerChip[];
    /** True while a turn is currently streaming. */
    sending: boolean;
    /** Inject a queued message immediately into the running turn. */
    onSteer: (item: QueuedTurnItem) => void;
    /** Dispatch a queued message immediately when the chat is idle (e.g. after a stop or error). */
    onSendNow: (item: QueuedTurnItem) => void;
    /** Cancel / remove one queued message. */
    onRemove: (id: string) => void;
    /** Clear all queued messages. */
    onClearAll: () => void;
  }
  const { queued, chips, sending, onSteer, onSendNow, onRemove, onClearAll }: Props = $props();

  const visible = $derived(queued.length > 0 || chips.length > 0);
  const heading = $derived(
    queued.length > 1
      ? `Queued messages (${queued.length})`
      : queued.length === 1
        ? "Queued for next turn"
        : "Steering running turn",
  );
  const sublabel = $derived(
    queued.length > 0
      ? sending
        ? "Sends automatically when this turn finishes"
        : "Paused · send when ready"
      : "Applied at the next step boundary",
  );
</script>

{#if visible}
  <section class="queue-card" aria-label="Queued messages" data-testid="chat-queued-card">
    <header class="head">
      <span class="head-ico"><Icon name="steps" size="sm" /></span>
      <span class="title">{heading}</span>
      <span class="sub">{sublabel}</span>
      {#if queued.length > 1}
        <button type="button" class="clear-all" onclick={onClearAll} data-testid="queued-clear-all-btn">Clear all</button>
      {/if}
    </header>

    <ul class="rows">
      {#each chips as chip (chip.id)}
        <li class="row chip" data-testid="steering-chip-row" data-status={chip.status}>
          <span class="pill" class:applied={chip.status === "applied"}>
            <Icon name={chip.status === "applied" ? "check" : "bolt"} size="sm" />
            <span>{chip.status === "applied" ? "Steered" : "Steering"}</span>
          </span>
          <span class="text" use:tooltip={chip.text}>{chip.text}</span>
          <span class="state" role="status">{chipLabel(chip)}</span>
        </li>
      {/each}

      {#each queued as item (item.id)}
        <li class="row pending" data-testid="queued-message-row" data-steerable={item.steerable}>
          <span class="text" use:tooltip={item.text}>{item.text}</span>
          <span class="acts">
            {#if sending}
              {#if item.steerable}
                <button
                  type="button"
                  class="btn steer"
                  disabled={item.steering === true}
                  onclick={() => onSteer(item)}
                  use:tooltip={"Inject into the running turn at the next step"}
                  data-testid="queued-steer-btn"
                >
                  <Icon name="bolt" size="sm" />
                  <span>{item.steering ? "Steering…" : "Steer"}</span>
                </button>
              {:else}
                <span class="after-note">After turn</span>
              {/if}
            {:else}
              <button
                type="button"
                class="btn send-now"
                onclick={() => onSendNow(item)}
                data-testid="queued-send-now-btn"
              >
                <Icon name="send" size="sm" />
                <span>Send now</span>
              </button>
            {/if}
            <button
              type="button"
              class="remove"
              aria-label="Remove queued message"
              use:tooltip={"Remove from queue"}
              onclick={() => onRemove(item.id)}
              data-testid="queued-remove-btn"
            >
              <Icon name="x" size="sm" />
            </button>
          </span>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .queue-card {
    margin: 0 0 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text);
    flex-shrink: 0;
    min-width: 0;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--cortex-line);
  }
  .head-ico { display: inline-flex; color: var(--cortex-accent); }
  .title { font-weight: 600; color: var(--cortex-text); white-space: nowrap; }
  .sub { color: var(--cortex-text-3); flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .clear-all {
    padding: 2px 7px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-chip);
    background: none;
    color: var(--cortex-text-2);
    font: inherit;
    cursor: pointer;
  }
  .clear-all:hover { color: var(--cortex-text); border-color: var(--cortex-line-strong); }
  .rows {
    margin: 0;
    padding: 6px 8px;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 5px;
    max-height: 11rem;
    overflow-y: auto;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding: 5px 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
  }
  .row.chip[data-status="applied"] {
    border-color: color-mix(in srgb, var(--cortex-ok) 40%, var(--cortex-line));
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
    padding: 1px 6px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-accent-tint);
    color: var(--cortex-accent);
    font-weight: 500;
    font-size: var(--cortex-t-2xs);
  }
  .pill.applied {
    background: var(--cortex-ok-tint);
    color: var(--cortex-ok);
  }
  .text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--cortex-text);
  }
  .state { flex-shrink: 0; color: var(--cortex-text-2); font-size: var(--cortex-t-2xs); white-space: nowrap; }
  .row.chip[data-status="applied"] .state { color: var(--cortex-ok); }
  .acts { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border-radius: var(--cortex-r-chip);
    font: 500 var(--cortex-t-2xs) var(--cortex-font-ui);
    cursor: pointer;
    white-space: nowrap;
  }
  .btn.steer {
    border: 1px solid color-mix(in srgb, var(--cortex-accent) 45%, var(--cortex-line));
    background: var(--cortex-accent-tint);
    color: var(--cortex-accent);
  }
  .btn.steer:hover:not(:disabled) {
    background: var(--cortex-accent-fill);
    border-color: var(--cortex-accent-fill);
    color: var(--ra-accent-fg);
  }
  .btn.send-now {
    border: 1px solid var(--cortex-accent-fill);
    background: var(--cortex-accent-fill);
    color: var(--ra-accent-fg);
  }
  .btn.send-now:hover { filter: brightness(1.08); }
  .btn:disabled { opacity: 0.55; cursor: default; }
  .after-note { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); padding: 0 4px; white-space: nowrap; }
  .remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: 0;
    border-radius: var(--cortex-r-chip);
    background: none;
    color: var(--cortex-text-3);
    cursor: pointer;
  }
  .remove:hover { color: var(--cortex-text); background: var(--cortex-surface-3); }
  .btn:focus-visible, .remove:focus-visible, .clear-all:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }
  @media (max-width: 700px) {
    .queue-card { border-left: 0; border-right: 0; border-radius: 0; }
    .sub { display: none; }
  }
</style>
