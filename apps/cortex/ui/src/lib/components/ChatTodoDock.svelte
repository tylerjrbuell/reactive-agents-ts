<script lang="ts">
  import { addTodo, clearCompleted, todoDockMode, todoDockView, todoRowNote, toggleTodo, type TodoItem } from "$lib/todo-dock.js";
  import type { ChecklistEvidenceWire, ChecklistReconciliationView } from "@reactive-agents/ui-core";
  import Tooltip from "$lib/components/Tooltip.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  // The dock sits above the composer: registering it lifts toasts clear of both (and of "Add").
  import { toastKeepClear } from "$lib/toast-clearance.js";

  interface Props {
    /** The conversation's to-do list. */
    items: readonly TodoItem[];
    /** True while a turn is running: the server rejects edits mid-turn, so the controls are inert. */
    busy?: boolean;
    /** Session has the todo tool enabled: an empty list then shows a slim "+ To-do" add affordance. */
    enabled?: boolean;
    /** Evidence for rows the engine inferred done (display overlay keyed by row id). */
    inferred?: Readonly<Record<string, ChecklistEvidenceWire>>;
    /** The latest turn finished: pending rows then read "not marked done". */
    turnComplete?: boolean;
    /** The latest run's to-do outcome: rows the harness closed from evidence, and rows that ended with none. */
    reconciliation?: ChecklistReconciliationView;
    /** Persist an edited list (replaces the whole list). */
    onChange: (items: TodoItem[]) => void;
  }
  const { items, busy = false, enabled = false, inferred = {}, turnComplete = false, reconciliation, onChange }: Props = $props();

  const KEY = "cortex.chat.todoOpen";
  const read = (): boolean => {
    try {
      return localStorage.getItem(KEY) === "1";
    } catch {
      return false;
    }
  };
  let open = $state(read());
  const setOpen = (v: boolean) => {
    open = v;
    try {
      localStorage.setItem(KEY, v ? "1" : "0");
    } catch {
      /* per-viewer convenience only */
    }
  };

  let draft = $state("");
  const view = $derived(todoDockView(items));
  const mode = $derived(todoDockMode(items, enabled));
  const ICON = { pending: "circle", completed: "check-circle" } as const;

  function add() {
    if (busy || draft.trim().length === 0) return;
    onChange(addTodo(items, draft));
    draft = "";
  }
  const hasDone = $derived(view.done > 0);
</script>

{#if mode === "empty"}
  <section class="dock" aria-label="Conversation to-do list" data-testid="todo-dock-empty" data-open={open} use:toastKeepClear>
    <button type="button" class="pill" aria-expanded={open} aria-controls="todo-dock-body" onclick={() => setOpen(!open)} data-testid="todo-add-pill">
      <span class="chev"><Icon name="plus" size="sm" /></span>
      <span class="count">To-do</span>
      <span class="now"></span>
    </button>
    {#if open}
      <div id="todo-dock-body" class="panel">
        <form class="add" onsubmit={(e) => { e.preventDefault(); add(); }}>
          <input type="text" class="add-input" placeholder="Add a to-do…" aria-label="Add a to-do" bind:value={draft} disabled={busy} maxlength="200" />
          <button type="submit" class="btn" disabled={busy || draft.trim().length === 0}>Add</button>
        </form>
      </div>
    {/if}
  </section>
{:else if mode === "full"}
  <section class="dock" aria-label="Conversation to-do list" data-testid="todo-dock" data-open={open} use:toastKeepClear>
    <button type="button" class="pill" aria-expanded={open} aria-controls="todo-dock-body" onclick={() => setOpen(!open)} data-testid="todo-pill">
      <span class="chev" class:open><Icon name="chevron" size="sm" /></span>
      <span class="count">To-do {view.done}/{view.total}</span>
      {#if view.current}
        <span class="now" data-testid="todo-now"><span class="spin" aria-hidden="true"></span><span class="now-text">{view.current.title}</span></span>
      {:else if view.allDone}
        <span class="now done-note"><span class="ok"><Icon name="check-circle" size="sm" /></span>All done</span>
      {:else}
        <span class="now"></span>
      {/if}
      <span class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow={view.progressPct} aria-label="To-do progress">
        <span class="fill" style:width="{view.progressPct}%"></span>
      </span>
    </button>

    {#if open}
      <div id="todo-dock-body" class="panel">
        <ul class="rows">
          {#each items as it (it.id)}
            {@const note = todoRowNote(it, inferred, turnComplete, reconciliation)}
            <li class="row" class:current={view.current?.id === it.id} data-status={it.status}>
              <button
                type="button"
                class="tick"
                disabled={busy}
                aria-pressed={it.status === "completed"}
                aria-label={it.status === "completed" ? `Mark "${it.title}" not done` : `Mark "${it.title}" done`}
                onclick={() => onChange(toggleTodo(items, it.id))}
              >
                {#if note?.kind === "inferred" || note?.kind === "harness"}
                  <Tooltip text={note.tooltip} class="ico-wrap">
                    <span class="ico-inferred" data-testid="inferred-ico"><Icon name="check" size="sm" /></span>
                  </Tooltip>
                {:else if it.status === "in_progress"}
                  <span class="ico ico-run"><span class="spin" data-testid="todo-row-spin" aria-hidden="true"></span></span>
                {:else}
                  <span class="ico"><Icon name={ICON[it.status]} size="sm" /></span>
                {/if}
              </button>
              <span class="title">{it.title}{#if note?.kind === "unmarked"}<span class="unmarked" data-testid="unmarked-note"> · not marked done</span>{:else if note?.kind === "harness"}<span class="unmarked" data-testid="harness-note"> · {note.label}</span>{:else if note?.kind === "unresolved"}<span class="unmarked" data-testid="unresolved-note"> · not done: {note.reason}</span>{/if}</span>
            </li>
          {/each}
        </ul>
        <div class="tools">
          <form class="add" onsubmit={(e) => { e.preventDefault(); add(); }}>
            <input
              type="text"
              class="add-input"
              placeholder="Add a to-do…"
              aria-label="Add a to-do"
              bind:value={draft}
              disabled={busy}
              maxlength="200"
            />
            <button type="submit" class="btn" disabled={busy || draft.trim().length === 0}>Add</button>
          </form>
          <span class="spacer"></span>
          <button type="button" class="btn" disabled={busy || !hasDone} onclick={() => onChange(clearCompleted(items))}>Clear completed</button>
          <button type="button" class="btn" disabled={busy} onclick={() => onChange([])}>Clear all</button>
        </div>
      </div>
    {/if}
  </section>
{/if}

<style>
  .dock {
    margin: 0 0 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text);
    flex-shrink: 0;
  }
  .pill {
    display: flex; width: 100%; align-items: center; gap: 0.5rem;
    padding: 0.375rem 0.625rem; background: none; border: 0; cursor: pointer;
    font: inherit; color: inherit; text-align: left;
  }
  .pill:focus-visible, .tick:focus-visible, .btn:focus-visible, .add-input:focus-visible {
    outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px;
  }
  .count { font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .chev { display: inline-flex; color: var(--cortex-text-3); transition: transform 150ms; }
  .chev.open { transform: rotate(90deg); }
  .dock { min-width: 0; }
  .now {
    flex: 1; min-width: 0; display: inline-flex; align-items: center; gap: 0.375rem;
    color: var(--cortex-text);
  }
  .now-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .done-note { color: var(--cortex-text-2); }
  .ok { display: inline-flex; color: var(--cortex-ok); }
  .spin {
    width: 8px; height: 8px; flex: none; border-radius: 9999px; box-sizing: border-box;
    border: 1.5px solid var(--cortex-line); border-top-color: var(--cortex-accent);
  }
  .bar { width: 4.5rem; flex: none; height: 3px; border-radius: 2px; background: var(--cortex-line); overflow: hidden; }
  .fill { display: block; height: 100%; background: var(--cortex-ok); transition: width 200ms ease-out; }

  .panel { border-top: 1px solid var(--cortex-line); padding: 0.375rem 0.625rem 0.5rem; }
  .rows { margin: 0; padding: 0; list-style: none; max-height: 11rem; overflow-y: auto; }
  .row { display: flex; align-items: flex-start; gap: 0.25rem; padding: 0.0625rem 0.25rem; border-radius: 4px; line-height: 1.5; }
  .row.current { background: var(--cortex-accent-tint); }
  .row .title { padding-top: 0.0625rem; min-width: 0; overflow-wrap: anywhere; }
  .row[data-status="pending"] .title { color: var(--cortex-text-2); }
  .row[data-status="completed"] .title { color: var(--cortex-text-2); text-decoration: line-through; opacity: 0.7; }
  .row.current .title { color: var(--cortex-text); font-weight: 600; }
  .tick { flex: none; display: inline-flex; padding: 0; background: none; border: 0; cursor: pointer; color: var(--cortex-text-2); }
  .tick:disabled { cursor: default; opacity: 0.6; }
  .ico { display: inline-flex; padding-top: 2px; }
  .row[data-status="completed"] .ico { color: var(--cortex-ok); }
  /* In-progress row marker = the header's .spin ring, centered in the same 14px slot the icons use. */
  .ico-run { width: 14px; height: 14px; align-items: center; justify-content: center; box-sizing: content-box; padding-top: 2px; }

  .unmarked { color: var(--cortex-text-2); font-style: italic; opacity: 0.8; }
  /* Inferred = done by deterministic evidence, not marked: dashed ring instead of the solid check. */
  .ico-inferred {
    display: inline-flex; align-items: center; justify-content: center;
    width: 13px; height: 13px; margin: 1px; box-sizing: border-box; border-radius: 9999px;
    border: 1.5px dashed var(--cortex-ok); color: var(--cortex-ok); cursor: help;
  }
  .ico-inferred :global(.cx-icon) { width: 9px; height: 9px; }

  .tools { display: flex; flex-wrap: wrap; align-items: center; gap: 0.375rem; margin-top: 0.5rem; }
  .spacer { flex: 1; }
  .add { display: flex; gap: 0.25rem; flex: 1 1 12rem; min-width: 0; }
  .add-input {
    flex: 1; min-width: 0; padding: 0.1875rem 0.5rem; font: inherit; color: var(--cortex-text);
    background: var(--cortex-surface-2); border: 1px solid var(--cortex-line); border-radius: 6px;
  }
  .add-input::placeholder { color: var(--cortex-text-2); }
  .btn {
    padding: 0.1875rem 0.5rem; font: inherit; color: var(--cortex-text-2); cursor: pointer;
    background: none; border: 1px solid var(--cortex-line); border-radius: 6px;
  }
  .btn:hover:not(:disabled) { color: var(--cortex-text); border-color: var(--cortex-line-strong); }
  .btn:disabled { cursor: default; opacity: 0.45; }

  @media (max-width: 700px) {
    .dock { border-left: 0; border-right: 0; border-radius: 0; }
    .bar { width: 2.5rem; }
  }
  @media (prefers-reduced-motion: no-preference) {
    .spin { animation: dock-spin 0.9s linear infinite; }
  }
  @keyframes dock-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .chev, .fill { transition: none; }
  }
</style>
