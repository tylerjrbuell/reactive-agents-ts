<script lang="ts">
  /**
   * The fill step for a picked prompt with `{{name}}` placeholders: one field per variable,
   * pre-filled with its last-used value. Insert confirms (Enter in a field too), Cancel or Esc
   * inserts nothing. Built from kit parts only.
   */
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";

  interface Props {
    names: string[];
    defaults: Record<string, string>;
    /** Names the server already filled (a global or built-in variable); shown, not asked. */
    fromGlobal?: string[];
    onconfirm: (values: Record<string, string>) => void;
    oncancel: () => void;
  }
  let { names, defaults, fromGlobal = [], onconfirm, oncancel }: Props = $props();

  // Seeded once: the dialog is mounted fresh per pick.
  // svelte-ignore state_referenced_locally
  let values = $state<Record<string, string>>({ ...defaults });
  const uid = $props.id();

  function submit(e: Event) {
    e.preventDefault();
    onconfirm({ ...values });
  }
</script>

<Overlay open title="Fill in the prompt" onclose={oncancel} width={420}>
  <form id="{uid}-form" class="fill" onsubmit={submit}>
    {#each names as name (name)}
      <Field id="{uid}-{name}" label={name}>
        <Input id="{uid}-{name}" bind:value={values[name]} placeholder={`{{${name}}}`} />
      </Field>
    {/each}
    {#if fromGlobal.length > 0}
      <div class="from-global" role="group" aria-label="Filled from global variables">
        {#each fromGlobal as name (name)}<Chip data>{`{{${name}}}`} from global</Chip>{/each}
      </div>
    {/if}
  </form>
  {#snippet actions()}
    <Button variant="ghost" onclick={oncancel}>Cancel</Button>
    <Button variant="primary" type="submit" form="{uid}-form">Insert</Button>
  {/snippet}
</Overlay>

<style>
  .fill {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .from-global {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
</style>
