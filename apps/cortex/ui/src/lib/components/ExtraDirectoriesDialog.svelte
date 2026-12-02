<script lang="ts">
  /**
   * The chat's "Extra directories" dialog: folders the agent may use beside its workspace,
   * the Lab's `AdditionalRootsField` in a modal. Same rules as the Lab (a path is kept as typed,
   * `~` and `~/dir` expand, relative and `~user` paths are flagged, read only unless you choose
   * Read and write); Save stays off while the list has a problem. A chat bound to a saved agent
   * shows the agent's list read only: detach the chat from the agent to change it. Escape or the
   * backdrop closes without a change. List logic: `$lib/chat-directories.ts`, `$lib/additional-roots.ts`.
   */
  import { untrack } from "svelte";
  import { portal } from "$lib/actions/portal.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import AdditionalRootsField from "$lib/components/AdditionalRootsField.svelte";
  import { accessLabel, accessOf, type ExtraRoot } from "$lib/additional-roots.js";
  import { directoriesSaveable } from "$lib/chat-directories.js";

  interface Props {
    roots: readonly ExtraRoot[];
    /** Name of the saved agent that owns the list; set makes the dialog read only. */
    boundTo?: string | undefined;
    onSave: (roots: ExtraRoot[]) => void;
    onClose: () => void;
  }
  const { roots, boundTo, onSave, onClose }: Props = $props();
  const body = typeof document === "undefined" ? undefined : document.body;

  // The dialog edits a copy; nothing reaches the chat until Save.
  // The dialog mounts afresh each time it opens, so the starting list is read once.
  let draft = $state<ExtraRoot[]>(untrack(() => roots.map((r) => ({ ...r }))));
  const saveable = $derived(directoriesSaveable(draft));
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && (e.preventDefault(), onClose())} />

<div use:portal={body} class="fixed inset-0 z-modal flex items-center justify-center bg-canvas/70 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="dirs-dialog-title" data-testid="extra-directories-dialog">
  <button type="button" class="absolute inset-0 h-full w-full cursor-default border-0 bg-transparent" onclick={onClose} aria-label="Close dialog"></button>
  <div class="relative z-10 mx-4 w-full max-w-lg rounded-xl border border-[color:var(--cortex-line)] bg-[var(--cortex-surface-1)] p-4 shadow-xl">
    <h3 id="dirs-dialog-title" class="mb-1 text-sm font-semibold text-[var(--cortex-text)]">Extra directories for this chat</h3>
    <p class="mb-3 text-[length:var(--cortex-t-sm)] leading-relaxed text-[var(--cortex-text-2)]">
      Folders the agent may use besides its workspace, by file tools and the shell. Each is read only unless you choose Read and write. Nothing outside the workspace and this list is reachable. Applies to your next message.
    </p>
    {#if boundTo}
      <p class="mb-2 text-[length:var(--cortex-t-sm)] text-[var(--cortex-text-2)]" data-testid="directories-bound-note">This chat uses the saved agent {boundTo}'s directories. Detach the chat from the agent to change them.</p>
      {#if roots.length === 0}
        <p class="text-[length:var(--cortex-t-sm)] text-[var(--cortex-text-2)]">The agent has no extra directories.</p>
      {:else}
        <ul class="grid gap-1 p-0" style="list-style:none" aria-label="Extra directories (read only)">
          {#each roots as root (root.path)}
            <li class="flex items-center gap-2 text-[length:var(--cortex-t-sm)]">
              <span class="cx-mono min-w-0 flex-1 truncate">{root.path}</span>
              <Badge tone={accessOf(root) === "read-write" ? "warn" : "neutral"}>{accessLabel(accessOf(root))}</Badge>
            </li>
          {/each}
        </ul>
      {/if}
      <div class="mt-3 flex justify-end"><Button size="sm" onclick={onClose}>Close</Button></div>
    {:else}
      <AdditionalRootsField id="chat-extra-roots" roots={draft} onChange={(next) => (draft = next)} />
      <div class="mt-3 flex justify-end gap-2">
        <Button size="sm" onclick={onClose}>Cancel</Button>
        <Button size="sm" variant="primary" disabled={!saveable} onclick={() => onSave(draft)}>Save</Button>
      </div>
    {/if}
  </div>
</div>
