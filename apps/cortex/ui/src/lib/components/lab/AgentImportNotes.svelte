<script lang="ts">
  /**
   * What an agent-file import did not carry over (`agentImportNotes`): code tools
   * with no code here, MCP servers Cortex has not saved, secret references left
   * empty, telemetry and Cortex URL settings left out, fields with no setting,
   * and the file's model endpoint. When the file uses global variables, the same
   * variables block every import shows (`VariablesPlan`) sits below: what is
   * satisfied here, what the file carries, and your choices. Nothing is saved to
   * Variables until "Save variables"; that re-reads the file with your choices
   * and hands the result (fields follow a renamed variable) to `onImported`.
   */
  import { importAgentFile, type AgentFileImport, type AgentImportNote } from "$lib/agent-export.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { defaultChoices, withDecision, type VariablesPlanView } from "$lib/variables-transfer.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import VariablesPlan from "$lib/components/variables/VariablesPlan.svelte";

  interface Props {
    /** The imported file's name. */
    fileName: string;
    notes: readonly AgentImportNote[];
    /** The file's text, to re-read it with the variable choices. */
    text?: string;
    /** The file's variables plan from the import. */
    plan?: VariablesPlanView;
    /** Called with the re-read import after the variables were saved. */
    onImported?: (imported: AgentFileImport) => void;
    onClose: () => void;
  }
  const { fileName, notes, text = "", plan, onImported, onClose }: Props = $props();

  let choices = $state(defaultChoices());
  let current = $state<VariablesPlanView | undefined>(undefined);
  let busy = $state(false);
  const shown = $derived(current ?? plan);

  async function choose(name: string, value: string): Promise<void> {
    choices = withDecision(choices, name, value);
    busy = true;
    const r = await importAgentFile(text, undefined, { choices });
    busy = false;
    if (r.ok && r.value.variablesPlan) current = r.value.variablesPlan;
    else if (!r.ok) toast.error("Could not update the plan", r.error);
  }

  async function save(): Promise<void> {
    busy = true;
    const r = await importAgentFile(text, undefined, { choices, apply: true });
    busy = false;
    if (!r.ok) return void toast.error("Variables not saved", r.error);
    const o = r.value.variablesOutcome;
    toast.success("Variables saved", o ? `${o.created} created, ${o.overwritten} replaced` : fileName);
    onImported?.(r.value);
    onClose();
  }
</script>

<Overlay open title={`Imported ${fileName}`} onclose={onClose} width={560}>
  <div class="flex flex-col gap-3">
    {#if notes.length > 0}
      <p class="m-0 text-[13px] text-text-2">The agent is in the Builder. Some of the file did not carry over:</p>
      <ul class="m-0 flex list-none flex-col gap-3 p-0 text-[13px]" aria-label="Not imported">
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
    {:else}
      <p class="m-0 text-[13px] text-text-2">The agent is in the Builder.</p>
    {/if}
    {#if shown}
      <VariablesPlan plan={shown} onchoose={(n, v) => void choose(n, v)} disabled={busy} />
      <p class="m-0 text-[12px] text-text-3">Nothing is saved to Variables until you press Save variables.</p>
    {/if}
  </div>

  {#snippet actions()}
    {#if shown}
      <Button size="sm" variant="ghost" onclick={onClose}>Not now</Button>
      <Button size="sm" variant="primary" disabled={busy} onclick={() => void save()} data-testid="agent-import-save-variables">Save variables</Button>
    {:else}
      <Button size="sm" variant="primary" onclick={onClose}>Got it</Button>
    {/if}
  {/snippet}
</Overlay>
