<script lang="ts">
  /**
   * What an agent-file import did not carry over (`agentImportNotes`): code tools
   * with no code here, MCP servers Cortex has not saved, secret references left
   * empty, telemetry and Cortex URL settings left out, fields with no setting,
   * and the file's model endpoint.
   */
  import type { AgentImportNote } from "$lib/agent-export.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";

  interface Props {
    /** The imported file's name. */
    fileName: string;
    notes: readonly AgentImportNote[];
    onClose: () => void;
  }
  const { fileName, notes, onClose }: Props = $props();
</script>

<Overlay open title={`Imported ${fileName}`} onclose={onClose} width={560}>
  <div class="flex flex-col gap-3">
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
  </div>

  {#snippet actions()}
    <Button size="sm" variant="primary" onclick={onClose}>Got it</Button>
  {/snippet}
</Overlay>
