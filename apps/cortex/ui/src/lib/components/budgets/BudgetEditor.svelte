<script lang="ts">
  /**
   * Add or change one spend budget in a modal. Scope (all runs, one agent, one model), period (per run,
   * per day, per month), the limit in USD and the warning percent. A per-run budget is enforced by the
   * framework while the run executes; day and month budgets block new starts once used up (overridable
   * once, never silently). The server checks the body again and its message is shown as is.
   * Rules and words: `lib/budgets.ts`.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import { draftOf, draftProblem, emptyDraft, PERIOD_OPTIONS, SCOPE_OPTIONS, saveBudget, type BudgetDraft, type BudgetPeriod, type BudgetScope, type BudgetView } from "$lib/budgets.js";

  interface Props {
    open: boolean;
    /** The budget being changed; none adds one. */
    budget?: BudgetView | undefined;
    /** Saved agents a budget can cover. */
    agents: readonly { readonly id: string; readonly name: string }[];
    onclose: () => void;
    onsaved: () => void;
  }

  let { open, budget, agents, onclose, onsaved }: Props = $props();

  let draft = $state<BudgetDraft>(emptyDraft());
  let saving = $state(false);
  let serverError = $state<string | null>(null);
  let touched = $state(false);

  // A fresh form each time the modal opens (for the budget being changed, or a new one).
  $effect(() => {
    if (!open) return;
    draft = budget ? draftOf(budget) : emptyDraft();
    serverError = null;
    touched = false;
    saving = false;
  });

  const problem = $derived(draftProblem(draft));
  const agentOptions = $derived(agents.map((a) => ({ value: a.id, label: a.name })));

  async function save() {
    touched = true;
    if (problem) return;
    saving = true;
    serverError = null;
    const res = await saveBudget(draft, budget?.id);
    saving = false;
    if (!res.ok) {
      serverError = res.error;
      return;
    }
    onsaved();
  }
</script>

<Overlay {open} title={budget ? "Change budget" : "Add a budget"} kind="modal" width={480} {onclose}>
  <form
    class="form"
    onsubmit={(e) => {
      e.preventDefault();
      void save();
    }}
  >
    <Field id="bud-scope" label="Applies to">
      <Select id="bud-scope" bind:value={draft.scope} options={SCOPE_OPTIONS} onchange={(v) => { draft.scope = v as BudgetScope; draft.scopeId = ""; }} />
    </Field>

    {#if draft.scope === "agent"}
      <Field id="bud-agent" label="Agent" hint="Saved and gateway agents, and chats bound to one.">
        <Select id="bud-agent" bind:value={draft.scopeId} options={agentOptions} placeholder="Pick an agent" />
      </Field>
    {:else if draft.scope === "model"}
      <Field id="bud-model" label="Model" hint="provider/model, the way the Costs page names it.">
        <Input id="bud-model" mono bind:value={draft.scopeId} placeholder="anthropic/claude-sonnet-4-6" describedBy="bud-model-hint" />
      </Field>
    {/if}

    <Field id="bud-period" label="Period" hint={draft.period === "run" ? "The framework checks the cap when the agent proposes to finish, not before every model call, so a run that keeps calling tools can overshoot it before it ends. Use a day or month budget for a firm limit on new runs." : "UTC calendar window. When it is used up, new runs and chat turns that spend money are blocked until it resets; you can override once."}>
      <Select id="bud-period" bind:value={draft.period} options={PERIOD_OPTIONS} onchange={(v) => (draft.period = v as BudgetPeriod)} />
    </Field>

    <div class="pair">
      <Field id="bud-limit" label="Limit (USD)" error={touched && problem?.includes("limit") ? problem : undefined}>
        <Input id="bud-limit" mono inputmode="decimal" bind:value={draft.limitUsd} placeholder="5.00" />
      </Field>
      <Field id="bud-warn" label="Warn at (%)" error={touched && problem?.includes("percent") ? problem : undefined}>
        <Input id="bud-warn" mono inputmode="numeric" bind:value={draft.warnPct} />
      </Field>
    </div>

    <Switch id="bud-on" label="Enabled" bind:checked={draft.enabled} hint="A disabled budget is kept but does not warn, block or cap." />

    <p class="note">Local models cost nothing, so they never count toward a budget and are never blocked. A model without a known price adds no dollars.</p>

    {#if touched && problem && !problem.includes("limit") && !problem.includes("percent")}
      <p class="err" role="alert">{problem}</p>
    {/if}
    {#if serverError}
      <p class="err" role="alert">{serverError}</p>
    {/if}
  </form>
  {#snippet actions()}
    <Button onclick={onclose}>Cancel</Button>
    <Button variant="primary" disabled={saving} onclick={() => void save()}>{saving ? "Saving…" : budget ? "Save changes" : "Add budget"}</Button>
  {/snippet}
</Overlay>

<style>
  .form { display: grid; gap: 16px; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .note { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .err { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-bad); }
</style>
