<script lang="ts">
  import PromptFillDialog from "$lib/components/PromptFillDialog.svelte";
  import { pickPrompt } from "$lib/prompt-pick.js";
  import { promptPickRequest, takePromptEditIntent, takePromptPickRequest } from "$lib/stores/prompt-pick-request.js";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import PromptLibrary from "$lib/components/PromptLibrary.svelte";
  import Tooltip from "$lib/components/Tooltip.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import { lookupKnownValues } from "$lib/variables-data.js";
  import { promptStore, type PromptType, type StoredPrompt } from "$lib/stores/prompt-store.js";

  interface Props {
    /** Called with the chosen prompt body and the prompt itself (its attached tools). The popover closes itself. */
    onSelect: (body: string, prompt: StoredPrompt) => void;
    /** Restrict picker to these prompt types (e.g. ["system","persona"] next to a system-prompt field). */
    types?: PromptType[];
    /** Pre-selected type for the save form. */
    defaultSaveType?: PromptType;
    /** Preferred placement relative to the button; auto-flips if there is no room. */
    placement?: "up" | "down";
    title?: string;
    /** Ask for each `{{name}}` in a picked body before `onSelect` runs (cancel selects nothing). */
    fillVariables?: boolean;
    /** Answer the chat `/prompt` command's picks (`stores/prompt-pick-request.ts`); set on the chat composer's button only. */
    commandRequests?: boolean;
  }
  let {
    fillVariables = false,
    commandRequests = false,
    onSelect,
    types = [],
    defaultSaveType = "snippet",
    placement = "up",
    title = "Prompt library",
  }: Props = $props();

  const MARGIN = 8;
  const MAX_H = 360;

  let open = $state(false);
  let btnEl = $state<HTMLButtonElement | null>(null);
  let panelEl = $state<HTMLDivElement | null>(null);
  /** Anchored to the button's edge (not a guessed panel height), so it hugs the button whatever its size. */
  let pos = $state<{ vertical: "top" | "bottom"; offset: number; left: number; maxH: number }>({ vertical: "bottom", offset: 0, left: MARGIN, maxH: MAX_H });

  function place() {
    if (!btnEl) return;
    const r = btnEl.getBoundingClientRect();
    const spaceAbove = r.top - MARGIN - 4;
    const spaceBelow = window.innerHeight - r.bottom - MARGIN - 4;
    const openUp = placement === "up" ? spaceAbove >= Math.min(MAX_H, spaceBelow) : spaceBelow < Math.min(MAX_H, spaceAbove);
    // Start at the button's left edge; `clampIntoViewport` shifts it once the panel's real width is known.
    const left = Math.max(MARGIN, r.left);
    pos = openUp
      ? { vertical: "bottom", offset: window.innerHeight - r.top + 4, left, maxH: Math.min(MAX_H, spaceAbove) }
      : { vertical: "top", offset: r.bottom + 4, left, maxH: Math.min(MAX_H, spaceBelow) };
  }

  /** Pull the panel back inside the viewport using its measured width (button may sit at either edge). */
  $effect(() => {
    if (!open || !panelEl) return;
    const w = panelEl.offsetWidth;
    const left = Math.max(MARGIN, Math.min(pos.left, window.innerWidth - w - MARGIN));
    if (left !== pos.left) pos = { ...pos, left };
  });

  /** Unsaved inline edits and the prompt `/prompt edit` asked to open in the editor. */
  let dirtyEdit = $state(false);
  let editTarget = $state<StoredPrompt | null>(null);

  /** Close the popup; unsaved inline edits are confirmed first (the Lab drawer's discard dialog). */
  let asking = false;
  async function requestClose(refocus = false) {
    if (asking) return;
    if (dirtyEdit) {
      asking = true;
      const discard = await confirmAction({ title: "Discard changes?", message: "Your edits to the prompt have not been saved.", confirmLabel: "Discard", cancelLabel: "Keep editing" });
      asking = false;
      if (!discard) return;
    }
    open = false;
    dirtyEdit = false;
    editTarget = null;
    if (refocus) btnEl?.focus();
  }

  function toggle() {
    if (open) return void requestClose();
    open = true;
    place();
  }

  let fill = $state<{ names: string[]; defaults: Record<string, string>; fromGlobal: string[]; settle: (v: Record<string, string> | null) => void } | null>(null);

  // The popover's pick and the chat `/prompt` command share one path (`lib/prompt-pick.ts`).
  // A body that differs from the saved one is an inline "Use once": it goes through the same path as an override.
  async function choose(body: string, prompt: StoredPrompt) {
    open = false;
    dirtyEdit = false;
    editTarget = null;
    await pickPrompt(prompt, {
      fillVariables,
      ...(body !== prompt.body ? { override: { body } } : {}),
      onSelect,
      recordUse: (id) => promptStore.recordUse(id),
      known: (names) => lookupKnownValues(names),
      ask: (names, defaults, fromGlobal = []) => new Promise((settle) => (fill = { names, defaults, fromGlobal, settle })),
    });
    fill = null;
  }

  // Only the chat composer's button answers `/prompt`; it also loads the library the command lists.
  $effect(() => {
    if (!commandRequests) return;
    void promptStore.load();
    return promptPickRequest.subscribe((r) => {
      const prompt = r === null ? null : takePromptPickRequest();
      if (prompt === null) return;
      // `/prompt edit …`: open the popup with that prompt in the inline editor instead of picking.
      if (takePromptEditIntent()) {
        editTarget = prompt;
        open = true;
        place();
      } else void choose(prompt.body, prompt);
    });
  });

  // Portal the panel to <body> so it escapes overflow/backdrop-blur clipping.
  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return {
      destroy() {
        node.remove();
      },
    };
  }

  function onWindowChange() {
    if (open) place();
  }

  function onDocPointerDown(e: PointerEvent) {
    if (!open) return;
    const target = e.target as Node;
    if (btnEl?.contains(target)) return;
    if (panelEl?.contains(target)) return;
    // A dialog opened from the popup (its "Discard changes?" confirm, the fill dialog) is part of it.
    if (target instanceof Element && target.closest("[role=dialog]")) return;
    void requestClose();
  }

  function onKeydown(e: KeyboardEvent) {
    // The inline editor handles its own Escape (back to the list) and marks it handled.
    if (open && e.key === "Escape" && !e.defaultPrevented) void requestClose(true);
  }
</script>

<svelte:window onresize={onWindowChange} onscroll={onWindowChange} onkeydown={onKeydown} />
<svelte:document onpointerdown={onDocPointerDown} />

<Tooltip text={title} class="flex-shrink-0"><button
  bind:this={btnEl}
  type="button"
  onclick={toggle}
  aria-label={title}
  aria-expanded={open}
  class="grid h-[30px] w-[30px] flex-shrink-0 cursor-pointer place-items-center rounded-lg border-0 bg-transparent text-[var(--cortex-text-2)]
         transition-colors hover:bg-[var(--cortex-surface-2)] hover:text-[var(--cortex-text)]"
>
  <Icon name="book" />
</button></Tooltip>

{#if open}
  <div
    bind:this={panelEl}
    use:portal
    class="fixed z-modal rounded-xl border border-[var(--cortex-line)] bg-[var(--cortex-surface-1)] shadow-2xl"
    style="{pos.vertical}: {pos.offset}px; left: {pos.left}px; max-height: {pos.maxH}px; max-width: calc(100vw - 16px); overflow-y: auto;"
  >
    <PromptLibrary onSelect={choose} editPrompt={editTarget} ondirty={(d) => (dirtyEdit = d)} {types} {defaultSaveType} />
  </div>
{/if}

{#if fill}
  <PromptFillDialog names={fill.names} defaults={fill.defaults} fromGlobal={fill.fromGlobal} onconfirm={(v) => fill?.settle(v)} oncancel={() => fill?.settle(null)} />
{/if}
