<script lang="ts">
  /**
   * Inline editor of one saved prompt inside the picker popup: name and body (the Lab drawer's
   * fields, `prompt-editor/PromptTextFields.svelte`) and two actions. "Use once" (primary,
   * Cmd/Ctrl+Enter) hands the edited text to the pick path without saving; "Save and use" updates
   * the saved prompt first. Esc or Cancel returns to the list, asking first when there are unsaved
   * edits. Presentational: the host does the pick and the save (`prompt-inline-edit.ts` holds the
   * rules). Mount per prompt; the draft starts from `prompt` once.
   */
  import { untrack } from "svelte";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import type { StoredPrompt } from "$lib/stores/prompt-store.js";
  import { inlineDirty, inlineDraftOf, inlineErrors, inlineKey, type InlineDraft } from "$lib/prompt-inline-edit.js";
  import Button from "$lib/components/kit/Button.svelte";
  import PromptTextFields from "./prompt-editor/PromptTextFields.svelte";

  interface Props {
    prompt: StoredPrompt;
    /** Use the edited text without saving (host runs the pick path with an override). */
    onUseOnce: (draft: InlineDraft) => void;
    /** Save, then use; resolves false when the server refused it (the editor stays open). */
    onSave: (draft: InlineDraft) => Promise<boolean>;
    onCancel: () => void;
    /** Tells the host whether unsaved edits exist, so closing the popup can ask first. */
    ondirty?: (dirty: boolean) => void;
  }
  const { prompt, onUseOnce, onSave, onCancel, ondirty }: Props = $props();

  let draft = $state<InlineDraft>(untrack(() => inlineDraftOf(prompt)));
  let attempted = $state(false);
  let saving = $state(false);
  let failed = $state(false);
  const dirty = $derived(inlineDirty(draft, prompt));
  const label = $derived(`Edit ${prompt.name || "prompt"}`);

  $effect(() => ondirty?.(dirty));

  function useOnce() {
    attempted = true;
    if (Object.keys(inlineErrors(draft, "use-once")).length > 0) return;
    onUseOnce({ ...draft });
  }

  async function saveAndUse() {
    attempted = true;
    failed = false;
    if (saving || Object.keys(inlineErrors(draft, "save")).length > 0) return;
    saving = true;
    const ok = await onSave({ ...draft });
    saving = false;
    if (!ok) failed = true;
  }

  async function cancel() {
    if (saving) return;
    if (dirty) {
      const discard = await confirmAction({
        title: "Discard changes?",
        message: `Your changes to "${prompt.name || "Untitled"}" have not been saved.`,
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
      });
      if (!discard) return;
    }
    onCancel();
  }

  function onKeydown(e: KeyboardEvent) {
    const action = inlineKey(e);
    if (action === null) return;
    e.preventDefault();
    // Esc only leaves the editor: the popup's own Escape handler must not also close it.
    e.stopPropagation();
    if (action === "use-once") useOnce();
    else void cancel();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<form class="pie" aria-label={label} onsubmit={(e) => e.preventDefault()} onkeydown={onKeydown}>
  <PromptTextFields bind:name={draft.name} bind:body={draft.body} idPrefix="pie" errors={inlineErrors(draft, "save")} {attempted} rows={7} bodyClass="pie-body" focusBody />
  <p class="hint">Ctrl+Enter or Cmd+Enter uses once. Esc goes back.</p>
  <div class="actions">
    {#if failed}<p class="fail" role="alert">Could not save. Try again.</p>{/if}
    <Button size="sm" variant="ghost" onclick={() => void cancel()} disabled={saving}>Cancel</Button>
    <Button size="sm" onclick={() => void saveAndUse()} disabled={saving}>{saving ? "Saving…" : "Save and use"}</Button>
    <Button size="sm" variant="primary" icon="check" onclick={useOnce} disabled={saving}>Use once</Button>
  </div>
</form>

<style>
  .pie { display: grid; gap: 8px; min-width: 0; }
  :global(.pie-body) { resize: vertical; min-height: 6rem; }
  .hint { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; align-items: center; }
  .fail { margin: 0 auto 0 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
</style>
