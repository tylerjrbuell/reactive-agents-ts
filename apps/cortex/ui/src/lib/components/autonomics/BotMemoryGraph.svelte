<script lang="ts">
  /**
   * Zettelkasten Graph sub-tab inside `BotMemoryDrawer`.
   * Displays semantic nodes and typed Zettelkasten edges (`GET /api/memory/:agentId/graph`),
   * lets users inspect linked notes and add/remove typed links (`POST/DELETE /api/memory/:agentId/links`).
   */
  import { untrack } from "svelte";
  import {
    addMemoryLink,
    deleteMemoryLink,
    fetchMemoryGraph,
    type MemoryGraphEdge,
    type MemoryGraphNode,
    type MemoryGraphView,
  } from "$lib/memory-studio.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Select from "$lib/components/kit/Select.svelte";

  interface Props {
    agentId: string;
    onnotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let { agentId, onnotice }: Props = $props();

  let graph = $state<MemoryGraphView | null>(null);
  let loading = $state(true);
  let error = $state("");
  let selectedId = $state<string | null>(null);
  let linkTarget = $state("");
  let linkType = $state<MemoryGraphEdge["type"]>("supports");
  let linking = $state(false);

  const LINK_TYPES: readonly { value: MemoryGraphEdge["type"]; label: string }[] = [
    { value: "supports", label: "supports" },
    { value: "elaborates", label: "elaborates" },
    { value: "similar", label: "similar" },
    { value: "causes", label: "causes" },
    { value: "part-of", label: "part-of" },
    { value: "contradicts", label: "contradicts" },
  ];

  async function loadGraph(id: string, signal?: AbortSignal): Promise<void> {
    loading = true;
    error = "";
    try {
      const next = await fetchMemoryGraph(id, { depth: 2 }, fetch, signal);
      if (!signal?.aborted) {
        graph = next;
        if (selectedId && !next.nodes.some((n) => n.id === selectedId)) {
          selectedId = next.nodes[0]?.id ?? null;
        } else if (!selectedId && next.nodes.length > 0) {
          selectedId = next.nodes[0]!.id;
        }
      }
    } catch (e) {
      if (!signal?.aborted) {
        error = e instanceof Error ? e.message : "Could not load memory graph.";
        graph = null;
      }
    } finally {
      if (!signal?.aborted) loading = false;
    }
  }

  $effect(() => {
    const id = agentId;
    const ctrl = new AbortController();
    untrack(() => {
      void loadGraph(id, ctrl.signal);
    });
    return () => ctrl.abort();
  });

  const nodeById = $derived(new Map<string, MemoryGraphNode>((graph?.nodes ?? []).map((n) => [n.id, n])));
  const selectedNode = $derived(selectedId ? (nodeById.get(selectedId) ?? null) : null);
  const selectedEdges = $derived.by(() => {
    if (!selectedId || !graph) return [];
    return graph.edges.filter((e) => e.source === selectedId || e.target === selectedId);
  });
  const targetOptions = $derived(
    (graph?.nodes ?? [])
      .filter((n) => n.id !== selectedId)
      .map((n) => ({ value: n.id, label: (n.summary || n.content).slice(0, 60) })),
  );

  async function handleAddLink(): Promise<void> {
    if (!selectedId || !linkTarget) return;
    linking = true;
    try {
      await addMemoryLink(agentId, { source: selectedId, target: linkTarget, type: linkType });
      linkTarget = "";
      onnotice?.({ tone: "ok", text: "Added Zettelkasten link." });
      await loadGraph(agentId);
    } catch (e) {
      onnotice?.({ tone: "bad", text: e instanceof Error ? e.message : "Could not add link." });
    } finally {
      linking = false;
    }
  }

  async function handleDeleteLink(edge: MemoryGraphEdge): Promise<void> {
    try {
      await deleteMemoryLink(agentId, { source: edge.source, target: edge.target });
      onnotice?.({ tone: "ok", text: "Removed Zettelkasten link." });
      await loadGraph(agentId);
    } catch (e) {
      onnotice?.({ tone: "bad", text: e instanceof Error ? e.message : "Could not remove link." });
    }
  }
</script>

<div class="mg-wrap" data-testid="bot-memory-graph">
  {#if loading && !graph}
    <p class="mg-empty">Loading Zettelkasten graph…</p>
  {:else if error}
    <p class="mg-err" role="alert">{error}</p>
  {:else if !graph || graph.nodes.length === 0}
    <p class="mg-empty">No semantic notes in the Zettelkasten graph yet.</p>
  {:else}
    <div class="mg-summary">
      <span class="mg-mono">{graph.nodes.length} notes · {graph.edges.length} links</span>
      <Button size="sm" variant="ghost" icon="retry" disabled={loading} onclick={() => void loadGraph(agentId)}>
        Refresh
      </Button>
    </div>

    <ul class="mg-nodes" aria-label="Memory graph notes">
      {#each graph.nodes as node (node.id)}
        {@const degree = graph.edges.filter((e) => e.source === node.id || e.target === node.id).length}
        <li>
          <button
            type="button"
            class="mg-node"
            class:selected={selectedId === node.id}
            data-testid="mg-node-{node.id}"
            onclick={() => { selectedId = node.id; }}
          >
            <span class="mg-node-title">
              {#if node.pinned}<Icon name="pin" size="sm" />{/if}
              <span>{node.summary || node.content}</span>
            </span>
            <span class="mg-mono">{degree} {degree === 1 ? "link" : "links"}</span>
          </button>
        </li>
      {/each}
    </ul>

    {#if selectedNode}
      <div class="mg-detail" data-testid="mg-selected-detail">
        <p class="mg-detail-title">{selectedNode.summary || selectedNode.content}</p>
        {#if selectedNode.summary && selectedNode.content !== selectedNode.summary}
          <p class="mg-detail-body">{selectedNode.content}</p>
        {/if}

        <div class="mg-edges">
          <span class="mg-sub">Linked notes ({selectedEdges.length})</span>
          {#if selectedEdges.length === 0}
            <p class="mg-empty">No links yet for this note.</p>
          {:else}
            <ul class="mg-edge-list">
              {#each selectedEdges as edge (`${edge.source}:${edge.target}:${edge.type}`)}
                {@const otherId = edge.source === selectedNode.id ? edge.target : edge.source}
                {@const other = nodeById.get(otherId)}
                <li class="mg-edge-row">
                  <button
                    type="button"
                    class="mg-edge-jump"
                    onclick={() => { selectedId = otherId; }}
                  >
                    <Badge tone="neutral">{edge.type}</Badge>
                    <span class="mg-edge-label">{other ? (other.summary || other.content) : otherId}</span>
                  </button>
                  <IconButton
                    icon="unlink"
                    label="Remove link"
                    size="sm"
                    onclick={() => void handleDeleteLink(edge)}
                  />
                </li>
              {/each}
            </ul>
          {/if}
        </div>

        {#if targetOptions.length > 0}
          <div class="mg-link-form">
            <Select
              id="mg-link-type-{agentId}"
              value={linkType}
              options={LINK_TYPES}
              onchange={(v) => { linkType = v as MemoryGraphEdge["type"]; }}
            />
            <Select
              id="mg-link-target-{agentId}"
              value={linkTarget}
              options={[{ value: "", label: "Link to note…" }, ...targetOptions]}
              onchange={(v) => { linkTarget = v; }}
            />
            <Button
              size="sm"
              variant="default"
              icon="plus"
              disabled={!linkTarget || linking}
              onclick={() => void handleAddLink()}
              data-testid="mg-add-link-btn"
            >
              Link
            </Button>
          </div>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .mg-wrap { display: flex; flex-direction: column; gap: 10px; }
  .mg-summary { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .mg-mono { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .mg-empty { margin: 2px 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .mg-err { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
  .mg-nodes { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; max-height: 160px; overflow-y: auto; }
  .mg-node {
    width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 7px 10px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1); color: var(--cortex-text); text-align: left; cursor: pointer;
    font-family: var(--cortex-font-ui); font-size: var(--cortex-t-xs);
  }
  .mg-node:hover, .mg-node.selected { border-color: var(--cortex-line-strong); background: var(--cortex-surface-2); }
  .mg-node-title { display: inline-flex; align-items: center; gap: 5px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mg-detail {
    display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1);
  }
  .mg-detail-title { margin: 0; font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text); }
  .mg-detail-body { margin: 0; font-size: var(--cortex-t-2xs); color: var(--cortex-text-2); overflow-wrap: anywhere; }
  .mg-edges { display: flex; flex-direction: column; gap: 6px; }
  .mg-sub { font-size: var(--cortex-t-2xs); font-weight: 600; color: var(--cortex-text-2); }
  .mg-edge-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .mg-edge-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .mg-edge-jump {
    display: inline-flex; align-items: center; gap: 6px; min-width: 0; flex: 1;
    border: 0; background: transparent; padding: 2px 0; color: var(--cortex-text);
    font-family: var(--cortex-font-ui); font-size: var(--cortex-t-xs); text-align: left; cursor: pointer;
  }
  .mg-edge-jump:hover { color: var(--cortex-accent); }
  .mg-edge-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mg-link-form { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) auto; gap: 6px; align-items: center; }
</style>
