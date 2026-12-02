<script lang="ts">
  /**
   * The chat's modal config dialogs, opened from the command list and quick bar: the workspace
   * folder picker (`/workspace`) and the extra-directories editor (`/directories`). A choice goes
   * to `patch` (the session config PATCH, applied to the next message); `onClose` always runs
   * after, so the composer can take focus back. Kept out of ChatPanel so it stays a wiring file.
   */
  import ExtraDirectoriesDialog from "$lib/components/ExtraDirectoriesDialog.svelte";
  import WorkspacePickerDialog from "$lib/components/WorkspacePickerDialog.svelte";
  import { chatDirectories, directoriesPatch } from "$lib/chat-directories.js";

  interface Props {
    /** Which dialog is open; `null` renders nothing. */
    open: "workspace" | "directories" | null;
    cfg: Readonly<Record<string, unknown>>;
    patch: (what: string, patch: Record<string, unknown>) => unknown;
    onClose: () => void;
  }
  const { open, cfg, patch, onClose }: Props = $props();
  const workspace = $derived(typeof cfg.workspace === "string" ? cfg.workspace : "");
  const dirs = $derived(chatDirectories(cfg));
</script>

{#if open === "workspace"}
  <WorkspacePickerDialog
    current={workspace}
    {onClose}
    onPick={(p) => {
      // Not applyConfig: the composer already holds the restored draft, which must survive the pick.
      void patch(p ? `Workspace ${p}` : "Workspace cleared", { workspace: p });
      onClose();
    }}
  />
{:else if open === "directories"}
  <ExtraDirectoriesDialog
    roots={dirs.roots}
    boundTo={dirs.boundTo}
    {onClose}
    onSave={(next) => {
      void patch(next.length > 0 ? `${next.length} extra ${next.length === 1 ? "directory" : "directories"}` : "Extra directories cleared", directoriesPatch(next));
      onClose();
    }}
  />
{/if}
