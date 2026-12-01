<script lang="ts">
  /**
   * The saved-prompt editor, a right-side drawer over the kit Overlay: sticky header and footer, the
   * body scrolls on its own and the prompt list stays visible behind it. Core fields (name, type,
   * prompt with a live size count and detected `{{variables}}`, tags) are always open; the
   * registry's sections (`lib/prompt-editor-sections.ts`: tools, run settings) fold away to a
   * one-line summary and a count. Closing with unsaved changes asks first; Esc closes (same guard),
   * Cmd/Ctrl+Enter saves, and focus returns to the control that opened it (the Overlay). All rules
   * live in `lib/prompt-editor-state.ts`; saving is the host's (`onSave`). Mount per prompt
   * (`{#key}`): the draft starts from `prompt` once.
   */
  import { untrack } from "svelte";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import { PROMPT_TYPES, PROMPT_TYPE_LABEL, type PromptSaveInput, type PromptType, type StoredPrompt } from "$lib/stores/prompt-store.js";
  import {
    bodyStats,
    closeAction,
    draftFromPrompt,
    draftToInput,
    emptyDraft,
    isDirty,
    isSaveShortcut,
    validateDraft,
    type PromptDraft,
  } from "$lib/prompt-editor-state.js";
  import { sectionSummaries } from "$lib/prompt-editor-sections.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import PromptEditorSection from "./PromptEditorSection.svelte";
  import { SECTION_COMPONENTS } from "./sections.js";

  interface Props {
    /** The prompt being edited; null writes a new one. */
    prompt: StoredPrompt | null;
    /** Type a new prompt starts with (the list's active type filter). */
    initialType?: PromptType;
    /** Words a saved MCP server by name in the Tools summary. */
    serverLabel?: (id: string) => string;
    /** Save the draft; resolves false when the server refused it (the drawer stays open). */
    onSave: (input: PromptSaveInput) => Promise<boolean>;
    onclose: () => void;
  }
  const { prompt, initialType = "snippet", serverLabel = (id) => id, onSave, onclose }: Props = $props();

  const baseline: PromptDraft = untrack(() => (prompt ? draftFromPrompt(prompt) : emptyDraft(initialType)));
  let draft = $state<PromptDraft>(structuredClone(baseline));
  let saving = $state(false);
  let attempted = $state(false);
  let failed = $state(false);
  let openIds = $state<string[]>(untrack(() => sectionSummaries(baseline).filter((s) => s.defaultOpen).map((s) => s.id)));

  const creating = untrack(() => prompt === null);
  const errors = $derived(validateDraft(draft));
  const dirty = $derived(isDirty(draft, baseline));
  const stats = $derived(bodyStats(draft.body));
  const sections = $derived(sectionSummaries(draft, serverLabel));
  const title = $derived(creating ? "New prompt" : `Edit ${draft.name.trim() || "prompt"}`);

  const plural = (n: number, one: string): string => `${n.toLocaleString()} ${n === 1 ? one : `${one}s`}`;

  async function save() {
    if (saving) return;
    attempted = true;
    failed = false;
    if (Object.keys(errors).length > 0) return;
    saving = true;
    const ok = await onSave(draftToInput(draft));
    saving = false;
    if (ok) onclose();
    else failed = true;
  }

  async function requestClose() {
    const action = closeAction(dirty, saving);
    if (action === "ignore") return;
    if (action === "confirm") {
      const discard = await confirmAction({
        title: "Discard changes?",
        message: creating ? "This prompt has not been saved." : `Your changes to "${prompt?.name || "Untitled"}" have not been saved.`,
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
      });
      if (!discard) return;
    }
    onclose();
  }

  function toggle(id: string) {
    openIds = openIds.includes(id) ? openIds.filter((x) => x !== id) : [...openIds, id];
  }

  function onKeydown(e: KeyboardEvent) {
    if (!isSaveShortcut(e)) return;
    e.preventDefault();
    void save();
  }
</script>

<Overlay open kind="drawer" width={640} {title} onclose={() => void requestClose()} class="ped-panel">
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <form class="ped" aria-label={title} onsubmit={(e) => e.preventDefault()} onkeydown={onKeydown}>
    <div class="grid">
      <Field id="ped-name" label="Name" error={attempted ? errors.name : undefined}>
        <Input id="ped-name" bind:value={draft.name} placeholder="Release notes" invalid={attempted && errors.name !== undefined} describedBy="ped-name-error" />
      </Field>
      <Field id="ped-type" label="Type">
        <Select
          id="ped-type"
          value={draft.type}
          options={PROMPT_TYPES.map((ty) => ({ value: ty, label: PROMPT_TYPE_LABEL[ty] }))}
          onchange={(v) => (draft.type = PROMPT_TYPES.find((ty) => ty === v) ?? draft.type)}
        />
      </Field>
    </div>

    <div class="body-block">
      <Field id="ped-body" label="Prompt" error={attempted ? errors.body : undefined} hint={"{{name}} placeholders resolve where templates do."}>
        <Textarea
          id="ped-body"
          class="ped-body"
          bind:value={draft.body}
          rows={12}
          placeholder="The prompt text"
          invalid={attempted && errors.body !== undefined}
          describedBy={attempted && errors.body ? "ped-body-error" : "ped-body-hint"}
        />
      </Field>
      <p class="stats" data-testid="body-stats">{plural(stats.chars, "character")} · ~{plural(stats.tokens, "token")}</p>
      {#if stats.variables.length > 0}
        <div class="vars" role="group" aria-label="Variables in this prompt">
          {#each stats.variables as v (v)}<Chip data>{`{{${v}}}`}</Chip>{/each}
        </div>
      {/if}
    </div>

    <Field id="ped-tags" label="Tags" hint="Optional, comma separated.">
      <Input id="ped-tags" bind:value={draft.tags} placeholder="research, release" describedBy="ped-tags-hint" />
    </Field>

    <div class="sections">
      {#each sections as s (s.id)}
        {@const Body = SECTION_COMPONENTS[s.id]}
        <PromptEditorSection id={s.id} title={s.title} summary={s.summary} badge={s.badge} open={openIds.includes(s.id)} ontoggle={() => toggle(s.id)}>
          <Body bind:value={draft.attachments} id="ped-{s.id}" />
        </PromptEditorSection>
      {/each}
    </div>
  </form>

  {#snippet actions()}
    {#if failed}<p class="fail" role="alert">Could not save. Try again.</p>{/if}
    <Button variant="ghost" onclick={() => void requestClose()} disabled={saving}>Cancel</Button>
    <Button variant="primary" icon="check" title="Ctrl+Enter or Cmd+Enter" onclick={() => void save()} disabled={saving}>
      {saving ? "Saving…" : creating ? "Create prompt" : "Save changes"}
    </Button>
  {/snippet}
</Overlay>

<style>
  .ped { display: grid; gap: 16px; }
  .grid { display: grid; grid-template-columns: minmax(0, 1fr) 11rem; gap: 12px 16px; }
  :global(.ped-body) { min-height: 14rem; resize: vertical; }
  .body-block { display: grid; gap: 6px; }
  .stats { margin: 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .vars { display: flex; flex-wrap: wrap; gap: 6px; }
  .sections { display: grid; gap: 8px; }
  .fail { margin: 0 auto 0 0; align-self: center; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
  /* A narrow window turns the drawer into a full-width sheet. */
  :global(.ped-panel) { max-width: 100vw; }
  @media (max-width: 560px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
