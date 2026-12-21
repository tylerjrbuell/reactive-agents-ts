<script lang="ts">
  /**
   * Whisper-quiet 24px desktop-grade bottom status bar mounted once in
   * `+layout.svelte`. Displays live WS/server status dot, active run count,
   * and compact active session model / token / cost indicators with 0px
   * horizontal overflow across 1440x900 and 1024x768.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import { statusBarSummary } from "$lib/status-bar.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import type { WsStatus } from "$lib/stores/ws-client.js";

  interface Props {
    wsStatus: WsStatus;
    running: number;
  }

  let { wsStatus, running }: Props = $props();

  const chat = $derived($chatStore);
  const activeSession = $derived(
    chat.activeSessionId
      ? chat.sessions.find((s) => s.sessionId === chat.activeSessionId)
      : undefined,
  );
  const activeModel = $derived(
    typeof activeSession?.agentConfig?.model === "string"
      ? activeSession.agentConfig.model
      : typeof activeSession?.agentConfig?.provider === "string"
        ? activeSession.agentConfig.provider
        : null,
  );
  const view = $derived(
    statusBarSummary({
      wsStatus,
      running,
      model: activeModel,
      totalTokens: chat.activeTotals?.tokens ?? null,
      costUsd: chat.activeTotals?.costUsd ?? null,
    }),
  );
</script>

<footer class="status-bar" data-testid="cortex-status-bar" aria-label="Workspace status">
  <div class="sb-left">
    <span
      class="sb-item"
      use:tooltip={`Live server connection: ${view.wsLabel}`}
      data-testid="status-bar-ws"
    >
      <span class="sb-dot sb-dot-{view.wsTone}" aria-hidden="true"></span>
      <span>{view.wsLabel}</span>
    </span>
    <span class="sb-sep" aria-hidden="true"></span>
    <span class="sb-item sb-mono" class:sb-active={running > 0} data-testid="status-bar-runs">
      {view.runLabel}
    </span>
  </div>

  <div class="sb-right">
    {#if view.modelLabel}
      <span class="sb-item sb-model" use:tooltip={view.modelLabel} data-testid="status-bar-model">
        {view.modelLabel}
      </span>
    {/if}
    {#if view.tokenLabel}
      <span class="sb-sep" aria-hidden="true"></span>
      <span class="sb-item sb-mono" data-testid="status-bar-tokens">{view.tokenLabel}</span>
    {/if}
    {#if view.costLabel}
      <span class="sb-sep" aria-hidden="true"></span>
      <span class="sb-item sb-mono" data-testid="status-bar-cost">{view.costLabel}</span>
    {/if}
  </div>
</footer>

<style>
  .status-bar {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    height: 24px;
    padding: 0 12px;
    border-top: 1px solid var(--cortex-line);
    background: var(--cortex-canvas);
    color: var(--cortex-text-3);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    line-height: 1;
    overflow: hidden;
    box-sizing: border-box;
    user-select: none;
  }
  .sb-left,
  .sb-right {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .sb-right {
    justify-content: flex-end;
    flex-shrink: 1;
    overflow: hidden;
  }
  .sb-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    min-width: 0;
  }
  .sb-model {
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 220px;
    color: var(--cortex-text-2);
  }
  .sb-mono {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
  }
  .sb-active {
    color: var(--cortex-warn);
  }
  .sb-sep {
    width: 1px;
    height: 10px;
    background: var(--cortex-line);
    flex-shrink: 0;
  }
  .sb-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .sb-dot-ok {
    background: var(--cortex-ok);
  }
  .sb-dot-warn {
    background: var(--cortex-warn);
  }
  .sb-dot-bad {
    background: var(--cortex-bad);
  }
</style>
