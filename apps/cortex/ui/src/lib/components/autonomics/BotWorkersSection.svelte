<script lang="ts">
  /**
   * Unboxed, whisper-quiet Dynamic Subagent Workers section rendered inside
   * the Bot right pane (`Home` and `Team` tabs).
   *
   * - Single-click worker rows drill directly into that worker's dedicated Chat.
   * - Compact `+ Spawn worker` trigger opens an inline spawn form enforcing
   *   monotonic `child ⊆ parent` Tool Posture narrowing via kit `Select.svelte`.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import {
    policySummaryToPosture,
    type AutonomicEntry,
    type ToolPosture,
  } from "$lib/autonomics.js";
  import {
    allowedChildPostures,
    compactModelBadge,
    formatWorkerElapsed,
    spawnBotWorkerApi,
    workerStatusLabel,
  } from "$lib/bot-workers.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";

  interface Props {
    entry: AutonomicEntry;
    onNotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let { entry, onNotice }: Props = $props();

  let formOpen = $state(false);
  let name = $state("");
  let model = $state("");
  let posture = $state<ToolPosture>("read-only");
  let spawning = $state(false);
  let errorMsg = $state("");

  const workers = $derived(entry.workers ?? []);
  const parentPosture = $derived<ToolPosture>(
    entry.toolPosture ?? policySummaryToPosture(entry.policySummary),
  );
  const postureOptions = $derived(
    allowedChildPostures(parentPosture).map((p) => ({
      value: p,
      label: p === "read-only" ? "Read-only" : p === "explicit" ? "Explicit" : "Auto",
    })),
  );

  function openForm(): void {
    formOpen = true;
    errorMsg = "";
    const allowed = allowedChildPostures(parentPosture);
    if (!allowed.includes(posture)) {
      posture = allowed[0] ?? "read-only";
    }
  }

  async function handleSpawn(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      errorMsg = "Worker name is required.";
      return;
    }
    spawning = true;
    errorMsg = "";
    const res = await spawnBotWorkerApi(entry.id, {
      name: trimmed,
      toolPosture: posture,
      ...(model.trim() ? { model: model.trim() } : {}),
    });
    spawning = false;
    if (!res.ok) {
      errorMsg = res.error;
      onNotice?.({ tone: "bad", text: res.error });
      return;
    }
    name = "";
    model = "";
    formOpen = false;
    onNotice?.({ tone: "ok", text: `Spawned worker ${res.data.worker.slug}.` });
    await autonomicsStore.refresh();
  }
</script>

<section class="wk-section" aria-label="Subagent workers" data-testid="bot-workers-section">
  <div class="wk-head">
    <h4 class="wk-heading">
      Workers{#if workers.length > 0}<span class="wk-count">{workers.length}</span>{/if}
    </h4>
    {#if entry.configured}
      <button
        type="button"
        class="wk-spawn-trigger"
        data-testid="spawn-worker-trigger"
        onclick={() => (formOpen ? (formOpen = false) : openForm())}
      >
        <Icon name="plus" size="sm" />
        <span>Spawn worker</span>
      </button>
    {/if}
  </div>

  {#if formOpen}
    <form class="wk-form" onsubmit={handleSpawn} data-testid="spawn-worker-form">
      <div class="wk-field">
        <label class="wk-label" for="wk-name-{entry.id}">Worker name</label>
        <input
          id="wk-name-{entry.id}"
          type="text"
          class="cx-control h-8 bg-[var(--cortex-surface-1)]"
          placeholder="e.g. PR Reviewer"
          bind:value={name}
          disabled={spawning}
          data-testid="spawn-worker-name-input"
        />
      </div>

      <div class="wk-row-two">
        <div class="wk-field">
          <label class="wk-label" for="wk-posture-{entry.id}">Tool posture</label>
          <Select
            id="wk-posture-{entry.id}"
            value={posture}
            options={postureOptions}
            onchange={(v) => {
              posture = v as ToolPosture;
            }}
          />
        </div>
        <div class="wk-field">
          <label class="wk-label" for="wk-model-{entry.id}">Model (optional)</label>
          <input
            id="wk-model-{entry.id}"
            type="text"
            class="cx-control h-8 bg-[var(--cortex-surface-1)]"
            placeholder={entry.model ?? "Inherit parent"}
            bind:value={model}
            disabled={spawning}
          />
        </div>
      </div>

      {#if errorMsg}
        <p class="wk-error" role="alert">{errorMsg}</p>
      {/if}

      <div class="wk-form-actions">
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={spawning || !name.trim()}
          data-testid="spawn-worker-submit-btn"
        >
          {spawning ? "Spawning…" : "Spawn"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={spawning}
          onclick={() => {
            formOpen = false;
            errorMsg = "";
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  {/if}

  {#if workers.length === 0}
    <p class="wk-empty">No active subagent workers yet.</p>
  {:else}
    <ul class="wk-list">
      {#each workers as worker (worker.id)}
        {@const badge = compactModelBadge(worker.provider, worker.model)}
        {@const age = formatWorkerElapsed(worker.lastActiveAt)}
        <li>
          <a
            class="wk-row"
            href="/autonomics?agentId={encodeURIComponent(entry.id)}&workerId={encodeURIComponent(worker.id)}"
            data-testid="overview-worker-row-{worker.slug}"
            use:tooltip={`${worker.name} · ${workerStatusLabel(worker.status)} · ${worker.toolPosture}`}
          >
            <span
              class="wk-dot"
              class:wk-running={worker.status === "running"}
              class:wk-waiting={worker.status === "waiting"}
              class:wk-completed={worker.status === "completed"}
              class:wk-failed={worker.status === "failed"}
              aria-hidden="true"
            ></span>
            <span class="wk-slug">{worker.slug}</span>
            <span class="wk-badge">{badge}</span>
            {#if age}
              <span class="wk-age">{age}</span>
            {/if}
          </a>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .wk-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .wk-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .wk-heading {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    font-size: var(--cortex-t-2xs);
    font-weight: 500;
    color: var(--cortex-text-3);
  }
  .wk-count {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .wk-spawn-trigger {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-2xs);
    cursor: pointer;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .wk-spawn-trigger:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .wk-spawn-trigger:focus-visible,
  .wk-row:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -2px;
  }
  .wk-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
  }
  .wk-row-two {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 8px;
  }
  .wk-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .wk-label {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
  }
  .wk-error {
    margin: 0;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-bad);
  }
  .wk-form-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .wk-empty {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
  .wk-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .wk-row {
    display: flex;
    align-items: center;
    gap: 7px;
    min-height: 26px;
    padding: 3px 6px;
    border-radius: var(--cortex-r-ctl);
    color: var(--cortex-text-2);
    text-decoration: none;
    font-size: var(--cortex-t-xs);
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .wk-row:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .wk-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--cortex-text-3);
  }
  .wk-dot.wk-running {
    background: var(--cortex-accent);
  }
  .wk-dot.wk-waiting {
    background: var(--cortex-warn);
  }
  .wk-dot.wk-completed {
    background: var(--cortex-ok);
  }
  .wk-dot.wk-failed {
    background: var(--cortex-bad);
  }
  .wk-slug {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wk-badge,
  .wk-age {
    flex-shrink: 0;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .wk-badge {
    max-width: 84px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @media (prefers-reduced-motion: reduce) {
    .wk-spawn-trigger,
    .wk-row {
      transition: none;
    }
  }
</style>
