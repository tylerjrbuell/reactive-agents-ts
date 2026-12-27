<script lang="ts">
  /**
   * The chat's modal config dialogs, opened from the command list and quick bar: the workspace
   * folder picker (`/workspace`), the one-time `"Trust this workspace?"` gate (Item 355), and
   * the extra-directories editor (`/directories`). A choice goes to `patch` (the session config
   * PATCH, applied to the next message); `onClose` always runs after, so the composer can take
   * focus back. Kept out of ChatPanel so it stays a wiring file.
   */
  import ExtraDirectoriesDialog from "$lib/components/ExtraDirectoriesDialog.svelte";
  import WorkspacePickerDialog from "$lib/components/WorkspacePickerDialog.svelte";
  import WorkspaceTrustModal from "$lib/components/WorkspaceTrustModal.svelte";
  import { chatDirectories, directoriesPatch } from "$lib/chat-directories.js";
  import {
    checkWorkspaceTrustApi,
    grantWorkspaceTrustApi,
    type WorkspaceTrustCheckWire,
  } from "$lib/workspace-trust.js";

  interface Props {
    /** Which dialog is open; `null` renders nothing. */
    open: "workspace" | "directories" | null;
    /** Active chat session id (used for session-only `$HOME` workspace trust). */
    sessionId?: string;
    cfg: Readonly<Record<string, unknown>>;
    patch: (what: string, patch: Record<string, unknown>) => unknown;
    onClose: () => void;
  }
  const { open, sessionId, cfg, patch, onClose }: Props = $props();
  const workspace = $derived(typeof cfg.workspace === "string" ? cfg.workspace : "");
  const dirs = $derived(chatDirectories(cfg));

  let pendingTrust = $state<WorkspaceTrustCheckWire | null>(null);
  let trustBusy = $state(false);
  let trustError = $state<string | null>(null);

  async function handleWorkspacePick(p: string): Promise<void> {
    if (!p.trim()) {
      void patch("Workspace cleared", { workspace: "" });
      onClose();
      return;
    }
    const checked = await checkWorkspaceTrustApi(p, sessionId);
    if (!checked.ok || checked.status.trusted) {
      void patch(`Workspace ${p}`, { workspace: p });
      onClose();
      return;
    }
    trustError = null;
    pendingTrust = checked.status;
  }

  async function handleAcceptTrust(): Promise<void> {
    if (!pendingTrust) return;
    trustBusy = true;
    trustError = null;
    const res = await grantWorkspaceTrustApi(pendingTrust.canonicalPath, { sessionId });
    trustBusy = false;
    if (!res.ok) {
      trustError = res.error;
      return;
    }
    const chosen = pendingTrust.canonicalPath;
    pendingTrust = null;
    void patch(`Workspace ${chosen}`, { workspace: chosen });
    onClose();
  }

  function handleDeclineTrust(): void {
    pendingTrust = null;
    trustError = null;
    onClose();
  }
</script>

{#if pendingTrust}
  <WorkspaceTrustModal
    status={pendingTrust}
    busy={trustBusy}
    error={trustError}
    onAccept={() => void handleAcceptTrust()}
    onDecline={handleDeclineTrust}
  />
{:else if open === "workspace"}
  <WorkspacePickerDialog
    current={workspace}
    {onClose}
    onPick={(p) => void handleWorkspacePick(p)}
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
