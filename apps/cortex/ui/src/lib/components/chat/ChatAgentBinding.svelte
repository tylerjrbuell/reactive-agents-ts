<script lang="ts">
  /**
   * The chat header's agent binding: which saved agent this chat was built from
   * ("Continue in chat" from its run), with Detach to make it a plain chat. Renders
   * nothing for a plain chat. Detach keeps the config the chat already has.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { DETACH_AGENT_PATCH, boundAgentOf } from "$lib/chat-agent-binding.js";

  const sessionId = $derived($chatStore.activeSessionId);
  const agent = $derived(boundAgentOf($chatStore.sessions.find((s) => s.sessionId === sessionId)?.agentConfig));
  let busy = $state(false);

  async function detach() {
    if (!sessionId || busy) return;
    busy = true;
    try {
      await chatStore.patchSessionConfig(sessionId, DETACH_AGENT_PATCH);
      toast.success("Detached", "This is now a plain chat. Its settings stay as they were.");
    } catch (e) {
      toast.error("Detach failed", e instanceof Error ? e.message : String(e));
    } finally {
      busy = false;
    }
  }
</script>

{#if agent}
  <span class="agent" use:tooltip={"Built from this agent's saved configuration"}>
    <Icon name="agents" size="sm" />
    <span class="name">{agent.name}</span>
    <button type="button" class="detach" disabled={busy} aria-label="Detach from {agent.name}" use:tooltip={"Detach: make this a plain chat"} onclick={() => void detach()}>
      <Icon name="unlink" size="sm" />
    </button>
  </span>
{/if}

<style>
  .agent {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 24px;
    padding: 0 4px 0 8px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-2xs);
    white-space: nowrap;
  }
  .name {
    max-width: 22ch;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .detach {
    display: inline-grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border: 0;
    border-radius: var(--cortex-r-chip);
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  .detach:hover:not(:disabled) { background: var(--cortex-surface-3); color: var(--cortex-text); }
  .detach:focus-visible { outline: 2px solid var(--cortex-focus, var(--cortex-text-2)); outline-offset: 1px; }
  .detach:disabled { cursor: default; opacity: 0.6; }
</style>
