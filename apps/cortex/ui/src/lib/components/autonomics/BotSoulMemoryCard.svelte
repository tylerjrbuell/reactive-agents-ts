<script lang="ts">
  /**
   * Grouped "Soul & memory" card inside `BotSettingsPanel`.
   * - Soul: inline role/instructions + default run prompt editor persisted via `PATCH /api/autonomics/:id`.
   * - Memory: live count + inline `BotMemoryDrawer` for inspecting/deleting stale or poisoned notes.
   */
  import type { AutonomicEntry } from "$lib/autonomics.js";
  import { formatSoulPreview, summarizeBotMemory } from "$lib/bot-settings.js";
  import type { MemoryListing } from "$lib/memory-studio.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import BotMemoryDrawer from "$lib/components/autonomics/BotMemoryDrawer.svelte";
  import BotMemoryTidyCard from "$lib/components/autonomics/BotMemoryTidyCard.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";

  interface Props {
    entry: AutonomicEntry;
    memoryListing: MemoryListing | null;
    memoryLoading?: boolean;
    memoryError?: string;
    onrefreshMemory: () => void;
    onnotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let {
    entry,
    memoryListing,
    memoryLoading = false,
    memoryError = "",
    onrefreshMemory,
    onnotice,
  }: Props = $props();

  let soulOpen = $state(false);
  let memoryOpen = $state(false);
  let tidyOpen = $state(false);
  let draftSoul = $state("");
  let draftPrompt = $state("");
  let savingSoul = $state(false);

  const soulPreview = $derived(formatSoulPreview(entry.systemPrompt));
  const memorySummary = $derived(summarizeBotMemory(memoryListing));

  function toggleSoul(): void {
    const next = !soulOpen;
    soulOpen = next;
    if (next) {
      draftSoul = entry.systemPrompt ?? "";
      draftPrompt = entry.prompt ?? "";
    }
  }

  async function saveSoul(): Promise<void> {
    savingSoul = true;
    const res = await autonomicsStore.update(entry.id, {
      systemPrompt: draftSoul.trim() || null,
      prompt: draftPrompt.trim() || null,
    });
    savingSoul = false;
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    soulOpen = false;
    onnotice?.({ tone: "ok", text: "Saved soul instructions." });
  }
</script>

<section class="bs-group" aria-labelledby="bs-h-soul-memory" data-testid="bot-settings-soul-memory">
  <h2 id="bs-h-soul-memory" class="bs-group-title">Soul &amp; memory</h2>
  <div class="bs-card">
    <div class="bs-item">
      <button
        type="button"
        class="bs-row-btn"
        aria-expanded={soulOpen}
        onclick={toggleSoul}
        data-testid="bs-row-soul"
      >
        <span class="bs-ico"><Icon name="think" size="sm" /></span>
        <span class="bs-label-col">
          <span class="bs-row-title">Soul</span>
          <span class="bs-row-sub bs-ellipsis" use:tooltip={soulPreview}>{soulPreview}</span>
        </span>
        <span class="bs-summary-text">{entry.systemPrompt ? "Configured" : "Empty"}</span>
        <span class="bs-chev" class:open={soulOpen}><Icon name="chevron" size="sm" /></span>
      </button>
      {#if soulOpen}
        <div class="bs-drawer" data-testid="bs-drawer-soul">
          <Field id="bs-soul-text-{entry.id}" label="Role and instructions (SOUL)">
            <Textarea
              id="bs-soul-text-{entry.id}"
              bind:value={draftSoul}
              rows={5}
              placeholder="Define this autonomic's persona, operating principles, and escalation rules."
              data-testid="bs-soul-textarea"
            />
          </Field>
          <Field id="bs-prompt-text-{entry.id}" label="Default run prompt">
            <Input
              id="bs-prompt-text-{entry.id}"
              bind:value={draftPrompt}
              placeholder="Check open items and report anything requiring attention."
              data-testid="bs-prompt-input"
            />
          </Field>
          <div class="bs-drawer-actions">
            <Button size="sm" variant="ghost" onclick={() => { soulOpen = false; }}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon="check"
              disabled={savingSoul}
              onclick={() => void saveSoul()}
              data-testid="bs-save-soul"
            >
              {savingSoul ? "Saving…" : "Save soul"}
            </Button>
          </div>
        </div>
      {/if}
    </div>

    <div class="bs-item">
      <button
        type="button"
        class="bs-row-btn"
        aria-expanded={memoryOpen}
        onclick={() => { memoryOpen = !memoryOpen; }}
        data-testid="bs-row-memory"
      >
        <span class="bs-ico"><Icon name="book" size="sm" /></span>
        <span class="bs-label-col">
          <span class="bs-row-title">Memory</span>
          <span class="bs-row-sub">Inspect or clear semantic facts and learned workflows</span>
        </span>
        <span class="bs-summary-mono" data-testid="bs-memory-count">{memorySummary.label}</span>
        <span class="bs-chev" class:open={memoryOpen}><Icon name="chevron" size="sm" /></span>
      </button>
      {#if memoryOpen}
        <div class="bs-drawer">
          <BotMemoryDrawer
            agentId={entry.id}
            listing={memoryListing}
            loading={memoryLoading}
            error={memoryError}
            onrefresh={onrefreshMemory}
            {onnotice}
          />
        </div>
      {/if}
    </div>

    <div class="bs-item">
      <button
        type="button"
        class="bs-row-btn"
        aria-expanded={tidyOpen}
        onclick={() => { tidyOpen = !tidyOpen; }}
        data-testid="bs-row-tidy"
      >
        <span class="bs-ico"><Icon name="bolt" size="sm" /></span>
        <span class="bs-label-col">
          <span class="bs-row-title">Tidy memory</span>
          <span class="bs-row-sub">Scheduled zero-token dedupe, expiry, and poison scrub</span>
        </span>
        <span class="bs-summary-text">0-token</span>
        <span class="bs-chev" class:open={tidyOpen}><Icon name="chevron" size="sm" /></span>
      </button>
      {#if tidyOpen}
        <div class="bs-drawer" data-testid="bs-drawer-tidy">
          <BotMemoryTidyCard
            agentId={entry.id}
            {onrefreshMemory}
            {onnotice}
          />
        </div>
      {/if}
    </div>
  </div>
</section>

<style>
  .bs-group { display: flex; flex-direction: column; gap: 8px; }
  .bs-group-title {
    margin: 0; font-size: var(--cortex-t-sm); font-weight: 600;
    color: var(--cortex-text-2); padding-left: 2px;
  }
  .bs-card {
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1); overflow: hidden;
  }
  .bs-item:not(:last-child) { border-bottom: 1px solid var(--cortex-line); }
  .bs-row-btn {
    width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px 16px;
    text-align: left; background: transparent; border: 0; color: inherit;
    font-family: var(--cortex-font-ui); cursor: pointer; box-sizing: border-box;
    transition: background var(--cortex-d-fast) ease;
  }
  .bs-row-btn:hover { background: var(--cortex-surface-2); }
  .bs-ico {
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; flex: none; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); color: var(--cortex-text-2);
  }
  .bs-label-col { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
  .bs-row-title { font-size: var(--cortex-t-sm); font-weight: 500; color: var(--cortex-text); }
  .bs-row-sub { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .bs-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bs-summary-mono {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2);
    max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 1;
  }
  .bs-summary-text { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); flex: none; }
  .bs-chev {
    display: inline-flex; align-items: center; color: var(--cortex-text-3); flex: none;
    transition: transform var(--cortex-d-fast) var(--cortex-ease-out);
  }
  .bs-chev.open { transform: rotate(90deg); color: var(--cortex-text-2); }
  .bs-drawer {
    display: flex; flex-direction: column; gap: 12px;
    padding: 14px 16px 16px 56px; border-top: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
  }
  .bs-drawer-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
  @media (max-width: 680px) {
    .bs-drawer { padding: 12px 14px 14px; }
    .bs-summary-mono { max-width: 140px; }
  }
</style>
