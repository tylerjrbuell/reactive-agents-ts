<script lang="ts">
  /**
   * The Costs page's budgets: each budget with its spend against the limit, its state, when it resets
   * and the pace; add, change, turn off or remove. Day and month budgets measure recorded run spend;
   * a per-run cap shows only its limit (the framework checks it before each model call; a run can end up to one call over). Reads the
   * app-wide `budgetState` (`lib/stores/budget-watcher.ts`); every change refreshes it.
   */
  import { onMount } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Meter from "$lib/components/kit/Meter.svelte";
  import Panel from "$lib/components/kit/Panel.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { budgetState, refreshBudgets } from "$lib/stores/budget-watcher.js";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import { paceText, removeBudget, resetText, saveBudget, draftOf, statusText, stateTone, stateWord, type BudgetView } from "$lib/budgets.js";
  import BudgetEditor from "./BudgetEditor.svelte";

  interface Props {
    /** Show the panel title (Settings supplies its own section heading). */
    titled?: boolean;
  }
  const { titled = true }: Props = $props();

  let editing = $state<BudgetView | null>(null);
  let adding = $state(false);
  let agents = $state<readonly { id: string; name: string }[]>([]);
  const budgets = $derived($budgetState?.budgets ?? []);
  const max = $derived($budgetState?.maxBudgets ?? 50);
  const now = $derived($budgetState?.generatedAt ?? 0);

  onMount(() => {
    void refreshBudgets();
    void fetch(`${CORTEX_SERVER_URL}/api/agents`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: { agentId?: string; name?: string }[]) => {
        agents = rows.filter((r): r is { agentId: string; name: string } => typeof r.agentId === "string").map((r) => ({ id: r.agentId, name: r.name ?? r.agentId }));
      })
      .catch(() => undefined);
  });

  const done = () => {
    adding = false;
    editing = null;
    void refreshBudgets();
  };

  async function toggle(b: BudgetView, enabled: boolean) {
    const res = await saveBudget({ ...draftOf(b), enabled }, b.id);
    if (!res.ok) toast.error("Could not change the budget", res.error);
    void refreshBudgets();
  }

  async function remove(b: BudgetView) {
    if (!(await confirmAction({ title: "Remove budget?", message: `${b.label} (${statusText(b)}) and its alert history will be removed. Runs already started are not affected.`, confirmLabel: "Remove budget" }))) return;
    const res = await removeBudget(b.id);
    if (!res.ok) toast.error("Could not remove the budget", res.error);
    void refreshBudgets();
  }
</script>

<Panel title={titled ? "Budgets" : undefined} class="bud-panel">
  {#snippet actions()}
    <Button icon="plus" size="sm" disabled={budgets.length >= max} onclick={() => (adding = true)}>Add budget</Button>
  {/snippet}

  {#if budgets.length === 0}
    <EmptyState title="No budgets yet" description="Set a spend limit per run, day or month, for everything or for one agent or model. You are warned before the limit, and runs that would start past a used-up day or month budget are blocked until you override once." />
  {:else}
    <ul class="list" data-testid="budgets-list">
      {#each budgets as b (b.id)}
        <li class="row" class:off={!b.enabled} data-testid="budget-row">
          <div class="head">
            <span class="name">{b.label}</span>
            {#if b.status && b.enabled}
              <Badge tone={stateTone(b.status.state)}>{stateWord(b.status.state)}</Badge>
            {:else if !b.enabled}
              <Badge>Off</Badge>
            {:else}
              <Badge tone="io">Checked before each model call</Badge>
            {/if}
            <span class="spacer"></span>
            <Switch id={`bud-on-${b.id}`} label="On" checked={b.enabled} onchange={(v) => void toggle(b, v)} />
            <IconButton icon="edit" label={`Change ${b.label}`} onclick={() => (editing = b)} />
            <IconButton icon="trash" label={`Remove ${b.label}`} onclick={() => void remove(b)} />
          </div>
          <p class="amount" data-testid="budget-status">{statusText(b)} · warns at {b.warnPct}%</p>
          {#if b.status}
            <Meter value={Math.min(b.status.pct, 100)} max={100} label={`${b.label}: ${Math.round(b.status.pct)} percent used`} tone={b.status.state === "exceeded" ? "bad" : b.status.state === "warn" ? "warn" : "neutral"} />
            <p class="sub">{resetText(b.status.resetsAt, now)}{paceText(b) ? ` · ${paceText(b)}` : ""}{b.status.complete ? "" : " · Some calls had no known price, so spend is at least this."}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</Panel>

<BudgetEditor open={adding || editing !== null} budget={editing ?? undefined} {agents} onclose={() => { adding = false; editing = null; }} onsaved={done} />

<style>
  .list { list-style: none; margin: 0; padding: 0; display: grid; gap: 16px; }
  .row { display: grid; gap: 8px; padding-bottom: 16px; border-bottom: 1px solid var(--cortex-line); }
  .row:last-child { padding-bottom: 0; border-bottom: 0; }
  .row.off .amount, .row.off .name { color: var(--cortex-text-3); }
  .head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .name { font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .spacer { flex: 1; }
  .amount { margin: 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .sub { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
</style>
