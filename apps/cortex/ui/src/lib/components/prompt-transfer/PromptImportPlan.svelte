<script lang="ts">
  /**
   * The import preview: what each prompt of the file becomes (new, saved under a new name, replaces a saved
   * one, skipped), the attachments this machine cannot satisfy (grouped like `AgentImportNotes`) and the
   * prompts of the file that cannot be imported. Pure rendering of the server's plan.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import {
    actionLine,
    planSummary,
    problemLines,
    unsatisfiedNotes,
    type FileProblem,
    type ImportAction,
    type ImportPlanView,
  } from "$lib/prompt-transfer.js";

  interface Props {
    plan: ImportPlanView;
    problems?: readonly FileProblem[];
  }
  const { plan, problems = [] }: Props = $props();

  const notes = $derived(unsatisfiedNotes(plan));
  const issues = $derived(problemLines(problems));
  const TONE = { create: "ok", rename: "accent", overwrite: "warn", skip: "neutral" } as const satisfies Record<ImportAction, "ok" | "accent" | "warn" | "neutral">;
  const TAG = { create: "New", rename: "Renamed", overwrite: "Replaces", skip: "Skipped" } as const satisfies Record<ImportAction, string>;
</script>

<div class="flex flex-col gap-3">
  <p class="m-0 text-[13px] text-text" data-testid="import-summary">{planSummary(plan.counts)}</p>

  <ul class="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]" aria-label="Prompts in the file">
    {#each plan.items as item, i (i)}
      <li class="flex flex-col gap-0.5 rounded border border-line px-3 py-2">
        <span class="flex flex-wrap items-center gap-2">
          <Badge tone={TONE[item.action]}>{TAG[item.action]}</Badge>
          <span class="text-text">{item.finalName || "Untitled"}</span>
        </span>
        <span class="text-[12px] text-text-3">{actionLine(item)}</span>
        {#if item.attachedByName.length > 0 && item.action !== "skip"}
          <span class="text-[12px] text-text-3">Attached to your {item.attachedByName.map((n) => `“${n}”`).join(", ")} MCP {item.attachedByName.length === 1 ? "server" : "servers"} by name.</span>
        {/if}
      </li>
    {/each}
  </ul>

  {#if notes.length > 0}
    <div class="flex flex-col gap-2" data-testid="import-unsatisfied">
      <p class="m-0 text-[13px] text-text-2">Kept on the prompts as saved, but not available on this machine (a pick skips them and says so):</p>
      <ul class="m-0 flex list-none flex-col gap-2 p-0 text-[13px]" aria-label="Not available here">
        {#each notes as note (note.label)}
          <li class="flex flex-col gap-1">
            <span class="text-text">{note.label}</span>
            <span class="flex flex-wrap gap-x-2 gap-y-1">
              {#each note.items as item (item)}
                <code class="font-mono text-[12px] text-io">{item}</code>
              {/each}
            </span>
          </li>
        {/each}
      </ul>
    </div>
  {/if}

  {#if issues.length > 0}
    <div class="flex flex-col gap-1" data-testid="import-problems">
      <p class="m-0 text-[13px] text-text-2">These prompts in the file cannot be imported:</p>
      <ul class="m-0 flex list-none flex-col gap-1 p-0 text-[13px] text-text-3" aria-label="Not importable">
        {#each issues as line (line)}
          <li>{line}</li>
        {/each}
      </ul>
    </div>
  {/if}
</div>
