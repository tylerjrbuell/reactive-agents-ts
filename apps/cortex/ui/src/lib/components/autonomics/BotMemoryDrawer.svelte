<script lang="ts">
  /**
   * Inline Memory inspector for an Autonomic inside `BotSettingsPanel` → Soul & Memory.
   * - Facts tab: crisp **Pinned Core** section at the top with pin/unpin toggle on any
   *   semantic entry, plus regular semantic facts & procedural workflows.
   * - Graph tab: Zettelkasten links/relationships (`BotMemoryGraph`).
   */
  import {
    deleteMemoryEntry,
    filterEntries,
    memoryStudioHref,
    partitionPinnedSemantic,
    pinMemoryEntry,
    type MemoryListing,
    type SemanticMemory,
  } from "$lib/memory-studio.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import BotMemoryGraph from "$lib/components/autonomics/BotMemoryGraph.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Tabs from "$lib/components/kit/Tabs.svelte";

  interface Props {
    agentId: string;
    listing: MemoryListing | null;
    loading?: boolean;
    error?: string;
    onrefresh: () => void;
    onnotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let {
    agentId,
    listing,
    loading = false,
    error = "",
    onrefresh,
    onnotice,
  }: Props = $props();

  type SubTab = "facts" | "graph";
  let subTab = $state<SubTab>("facts");
  let query = $state("");
  let confirmingKey = $state<string | null>(null);
  let deletingKey = $state<string | null>(null);
  let pinningId = $state<string | null>(null);

  const semanticFiltered = $derived(
    listing ? filterEntries(listing.semantic, query) : [],
  );
  const partitioned = $derived(partitionPinnedSemantic(semanticFiltered));
  const proceduralFiltered = $derived(
    listing ? filterEntries(listing.procedural, query) : [],
  );
  const totalEditable = $derived(
    (listing?.semantic.length ?? 0) + (listing?.procedural.length ?? 0),
  );

  const subTabs = $derived([
    { id: "facts", label: "Facts", count: listing?.semantic.length ?? 0 },
    { id: "graph", label: "Graph" },
  ]);

  async function handlePin(item: SemanticMemory): Promise<void> {
    const nextPinned = !item.pinned;
    pinningId = item.id;
    try {
      await pinMemoryEntry(agentId, item.id, nextPinned);
      onnotice?.({
        tone: "ok",
        text: nextPinned ? "Pinned fact to core memory." : "Unpinned fact from core memory.",
      });
      onrefresh();
    } catch (err) {
      onnotice?.({
        tone: "bad",
        text: err instanceof Error ? err.message : "Could not update pin state.",
      });
    } finally {
      pinningId = null;
    }
  }

  async function handleDelete(layer: "semantic" | "procedural", id: string): Promise<void> {
    const key = `${layer}:${id}`;
    deletingKey = key;
    try {
      await deleteMemoryEntry(agentId, layer, id);
      confirmingKey = null;
      onnotice?.({ tone: "ok", text: "Deleted memory entry." });
      onrefresh();
    } catch (err) {
      onnotice?.({
        tone: "bad",
        text: err instanceof Error ? err.message : "Could not delete memory entry.",
      });
    } finally {
      deletingKey = null;
    }
  }
</script>

{#snippet semanticRow(item: SemanticMemory)}
  {@const key = `semantic:${item.id}`}
  {@const busy = deletingKey === key}
  {@const pinBusy = pinningId === item.id}
  <li class="bm-item" class:pinned={item.pinned} data-testid="bot-memory-item-{item.id}">
    <div class="bm-item-body">
      <p class="bm-content">{item.summary || item.content}</p>
      {#if item.summary && item.content && item.summary !== item.content}
        <p class="bm-detail">{item.content}</p>
      {/if}
      <div class="bm-meta">
        {#if item.pinned}
          <Badge tone="accent">Pinned</Badge>
        {/if}
        {#each item.tags as tag (tag)}
          <span class="bm-tag" data-testid="bot-memory-tag">{tag}</span>
        {/each}
        {#if item.verified}
          <Badge tone="ok">Verified</Badge>
        {/if}
        <span class="bm-mono" use:tooltip={`Importance ${item.importance.toFixed(2)} · Accessed ${item.accessCount}x`}>
          imp {item.importance.toFixed(2)}
        </span>
      </div>
    </div>
    <div class="bm-item-actions">
      <IconButton
        icon="pin"
        label={item.pinned ? "Unpin from core memory" : "Pin to core memory"}
        size="sm"
        disabled={pinBusy}
        onclick={() => void handlePin(item)}
        data-testid="bot-memory-pin-{item.id}"
      />
      {#if confirmingKey === key}
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          onclick={() => void handleDelete("semantic", item.id)}
          data-testid="bot-memory-confirm-delete-{item.id}"
        >
          {busy ? "Deleting…" : "Confirm"}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onclick={() => { confirmingKey = null; }}>
          Cancel
        </Button>
      {:else}
        <IconButton
          icon="trash"
          label="Delete memory entry"
          size="sm"
          onclick={() => { confirmingKey = key; }}
          data-testid="bot-memory-delete-{item.id}"
        />
      {/if}
    </div>
  </li>
{/snippet}

<div class="bm-wrap" data-testid="bot-memory-drawer">
  <Tabs
    items={subTabs}
    value={subTab}
    label="Bot memory views"
    idBase="bot-mem-sub-{agentId}"
    onchange={(id) => { if (id === "facts" || id === "graph") subTab = id; }}
  />

  {#if subTab === "graph"}
    <BotMemoryGraph {agentId} {onnotice} />
  {:else}
    <div class="bm-bar">
      <div class="bm-search">
        <Input
          id="bot-memory-filter-{agentId}"
          bind:value={query}
          placeholder="Filter facts or workflows…"
          data-testid="bot-memory-filter"
        />
      </div>
      <div class="bm-bar-actions">
        <Button size="sm" variant="ghost" icon="retry" disabled={loading} onclick={onrefresh}>
          Refresh
        </Button>
        <Button size="sm" variant="ghost" icon="external" href={memoryStudioHref(agentId)}>
          Memory studio
        </Button>
      </div>
    </div>

    {#if error}
      <p class="bm-err" role="alert">{error}</p>
    {:else if loading && !listing}
      <p class="bm-empty">Loading memory entries…</p>
    {:else if !listing || !listing.available || totalEditable === 0}
      <p class="bm-empty" data-testid="bot-memory-empty">
        No stored facts or workflows for {agentId} yet.
      </p>
    {:else if semanticFiltered.length === 0 && proceduralFiltered.length === 0}
      <p class="bm-empty">No memory entries match “{query.trim()}”.</p>
    {:else}
      <div class="bm-group" data-testid="bot-memory-pinned-core">
        <div class="bm-subhead">
          <Icon name="pin" size="sm" />
          <span>Pinned core</span>
          <span class="bm-count">{partitioned.pinned.length}</span>
        </div>
        {#if partitioned.pinned.length === 0}
          <p class="bm-empty">Pin durable facts to protect them from Tidy memory.</p>
        {:else}
          <ul class="bm-list">
            {#each partitioned.pinned as item (item.id)}
              {@render semanticRow(item)}
            {/each}
          </ul>
        {/if}
      </div>

      {#if partitioned.regular.length > 0}
        <div class="bm-group">
          <div class="bm-subhead">
            <span>Semantic facts</span>
            <span class="bm-count">{partitioned.regular.length}</span>
          </div>
          <ul class="bm-list">
            {#each partitioned.regular as item (item.id)}
              {@render semanticRow(item)}
            {/each}
          </ul>
        </div>
      {/if}

      {#if proceduralFiltered.length > 0}
        <div class="bm-group">
          <div class="bm-subhead">
            <span>Procedural workflows</span>
            <span class="bm-count">{proceduralFiltered.length}</span>
          </div>
          <ul class="bm-list">
            {#each proceduralFiltered as item (item.id)}
              {@const key = `procedural:${item.id}`}
              {@const busy = deletingKey === key}
              <li class="bm-item" data-testid="bot-memory-item-{item.id}">
                <div class="bm-item-body">
                  <p class="bm-content">{item.name}</p>
                  {#if item.description}
                    <p class="bm-detail">{item.description}</p>
                  {/if}
                  <div class="bm-meta">
                    {#each item.tags as tag (tag)}
                      <span class="bm-tag">{tag}</span>
                    {/each}
                    <span class="bm-mono">{item.useCount} {item.useCount === 1 ? "use" : "uses"}</span>
                  </div>
                </div>
                <div class="bm-item-actions">
                  {#if confirmingKey === key}
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onclick={() => void handleDelete("procedural", item.id)}
                      data-testid="bot-memory-confirm-delete-{item.id}"
                    >
                      {busy ? "Deleting…" : "Confirm"}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} onclick={() => { confirmingKey = null; }}>
                      Cancel
                    </Button>
                  {:else}
                    <IconButton
                      icon="trash"
                      label="Delete workflow"
                      size="sm"
                      onclick={() => { confirmingKey = key; }}
                      data-testid="bot-memory-delete-{item.id}"
                    />
                  {/if}
                </div>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .bm-wrap { display: flex; flex-direction: column; gap: 10px; }
  .bm-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .bm-search { flex: 1 1 200px; min-width: 0; }
  .bm-bar-actions { display: flex; align-items: center; gap: 4px; flex: none; }
  .bm-empty { margin: 4px 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .bm-err { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
  .bm-group { display: flex; flex-direction: column; gap: 6px; }
  .bm-subhead {
    display: flex; align-items: center; gap: 6px;
    font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2);
  }
  .bm-count {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .bm-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .bm-item {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    padding: 9px 11px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
  }
  .bm-item.pinned {
    border-color: var(--cortex-line-strong);
  }
  .bm-item-body { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; }
  .bm-content { margin: 0; font-size: var(--cortex-t-xs); font-weight: 500; color: var(--cortex-text); overflow-wrap: anywhere; }
  .bm-detail { margin: 0; font-size: var(--cortex-t-2xs); color: var(--cortex-text-2); overflow-wrap: anywhere; }
  .bm-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
  .bm-tag {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    padding: 1px 6px; border-radius: var(--cortex-r-chip);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
  }
  .bm-mono { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .bm-item-actions { display: flex; align-items: center; gap: 4px; flex: none; }
</style>
