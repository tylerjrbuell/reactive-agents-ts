<script lang="ts">
  /**
   * The variables block of an import preview, the same in every import (the variables file, the prompt
   * import drawer and the agent import notes): how each variable the content references is satisfied here
   * (set by the agent, global, built-in, not defined), what the plan does with each variable the file
   * carries, and the choices that are the importer's (create it, keep or replace on a name collision, save it
   * under a new name, skip it, or use a variable you already have). A secret is never created from a file: it
   * says it needs a value here. Pure rendering of the server's plan; the host owns the choices and re-previews.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import {
    actionLabel,
    decisionOf,
    decisionOptions,
    useLabel,
    type VariableAction,
    type VariablesPlanView,
  } from "$lib/variables-transfer.js";

  interface Props {
    plan: VariablesPlanView;
    /** Called with the variable's name and the picked choice; omit for a read-only block. */
    onchoose?: (name: string, value: string) => void;
    /** Whether the choices are locked (while a preview or the import runs). */
    disabled?: boolean;
  }
  const { plan, onchoose, disabled = false }: Props = $props();

  const uid = $props.id();
  const TONE = {
    create: "ok",
    same: "neutral",
    keep: "neutral",
    overwrite: "warn",
    rename: "accent",
    skip: "neutral",
    map: "accent",
    "needs-value": "warn",
    missing: "warn",
  } as const satisfies Record<VariableAction, "ok" | "neutral" | "warn" | "accent">;

  /** A value shown for a collision: one line, clipped. */
  const preview = (v: string): string => {
    const one = v.replace(/\s+/g, " ").trim();
    return one.length > 60 ? `${one.slice(0, 57)}…` : one;
  };
</script>

<section class="flex flex-col gap-3" aria-label="Variables" data-testid="variables-plan">
  <h3 class="m-0 text-[13px] font-semibold text-text">Variables</h3>

  {#if plan.uses.length > 0}
    <ul class="m-0 flex list-none flex-col gap-1 p-0 text-[13px]" aria-label="Variables this uses">
      {#each plan.uses as u (u.name + (u.secret ? "#s" : ""))}
        <li class="flex flex-wrap items-baseline gap-x-2">
          <code class="font-mono text-[12px] text-io">{u.secret ? `{{secret.${u.name}}}` : `{{${u.name}}}`}</code>
          <span class={u.satisfiedBy === "missing" ? "text-warn" : "text-text-2"} data-testid="use-{u.name}">{useLabel(u.satisfiedBy)}</span>
        </li>
      {/each}
    </ul>
  {/if}

  {#if plan.items.length > 0}
    <ul class="m-0 flex list-none flex-col gap-2 p-0 text-[13px]" aria-label="What happens to each variable">
      {#each plan.items as item (item.name + (item.secret ? "#s" : ""))}
        {@const options = decisionOptions(item, plan.mapTargets)}
        <li class="flex flex-col gap-1 rounded border border-line px-3 py-2" data-testid="variable-{item.name}">
          <span class="flex flex-wrap items-center gap-2">
            <Badge tone={TONE[item.action]}>{actionLabel(item.action)}</Badge>
            <code class="font-mono text-[12px] text-text">{item.secret ? `{{secret.${item.name}}}` : `{{${item.name}}}`}</code>
            {#if item.action === "rename" || item.action === "map"}
              <span class="text-[12px] text-text-3">as <code class="font-mono text-[12px] text-io">{`{{${item.finalName}}}`}</code></span>
            {/if}
          </span>
          {#if item.secret}
            <span class="text-[12px] text-text-3">
              {item.action === "same" ? "A secret with this name is set here." : "Define a secret with this name in Lab > Variables. A file never carries a secret's value."}
            </span>
          {:else if item.collides && item.value !== undefined}
            <span class="text-[12px] text-text-3">
              Here: <code class="font-mono text-[12px] text-text-2">{preview(item.existingValue ?? "")}</code> · file: <code class="font-mono text-[12px] text-text-2">{preview(item.value)}</code>
            </span>
          {:else if item.value !== undefined && item.action !== "same"}
            <span class="text-[12px] text-text-3">Value in the file: <code class="font-mono text-[12px] text-text-2">{preview(item.value)}</code></span>
          {:else if item.action === "missing"}
            <span class="text-[12px] text-text-3">Used here but not defined, and the file does not carry it.</span>
          {/if}
          {#if onchoose && options.length > 0}
            <Select
              id="{uid}-{item.name}"
              aria-label={`What to do with ${item.name}`}
              value={decisionOf(item)}
              options={options}
              {disabled}
              onchange={(v) => onchoose(item.name, v)}
            />
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#each plan.notes as note (note)}
    <p class="m-0 text-[12px] text-text-2">{note}</p>
  {/each}
</section>
