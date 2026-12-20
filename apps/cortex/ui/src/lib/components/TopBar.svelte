<script lang="ts">
  /**
   * Minimal 38px app frame top bar: neural mark, "Cortex", and current section
   * breadcrumb on the left; budget badge, running pill, command search trigger,
   * Right Inspector toggle, and theme switch on the right.
   * Primary mode navigation lives in the collapsible far-left `ActivityRail`.
   * While any agent runs or a chat reply streams, `TopBarEdge` sweeps below.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import NeuralMark from "$lib/components/kit/NeuralMark.svelte";
  import Status from "$lib/components/kit/Status.svelte";
  import TopBarEdge from "$lib/components/TopBarEdge.svelte";
  import BudgetBadge from "$lib/components/budgets/BudgetBadge.svelte";
  import NotificationBell from "$lib/components/NotificationBell.svelte";
  import { hasLeftSidebar, routeSectionLabel } from "$lib/activity-rail.js";
  import { busyBarState } from "$lib/chat-busy-bar.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { interruptPhase } from "$lib/stores/chat-interrupt.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { sliceInspectorFacts } from "$lib/bot-inbox.js";
  import type { WsStatus } from "$lib/stores/ws-client.js";

  interface Props {
    /** Current path (`$page.url.pathname`). */
    pathname: string;
    /** Agents working now (live cognitive states). */
    running: number;
    /** Live broadcast socket status (`wsClient.status`). */
    wsStatus?: WsStatus;
    isDark: boolean;
    onToggleTheme: () => void;
    onOpenPalette: () => void;
    /** Chat only: the narrow-screen sessions toggle. */
    chatSidebarOpen?: boolean;
    onToggleChatSidebar?: () => void;
  }

  let { pathname, running, wsStatus = "connected", isDark, onToggleTheme, onOpenPalette, chatSidebarOpen = false, onToggleChatSidebar }: Props = $props();

  // The one run indicator: any agent running or a chat reply in flight (Stop / Pause pending reads calm).
  const edgeState = $derived(busyBarState({ sending: running > 0 || $chatStore.sending, busy: false, phase: $interruptPhase }));
  const inspectorOpen = $derived($botInboxStore.inspectorOpen);
  const inspectorAttention = $derived(sliceInspectorFacts($botInboxStore.projection).attentionCount);
  const sectionLabel = $derived(routeSectionLabel(pathname));
  const showSidebarToggle = $derived(hasLeftSidebar(pathname));

  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
</script>

<header class="topbar">
  <TopBarEdge state={edgeState} />
  <div class="left">
    {#if onToggleChatSidebar && showSidebarToggle}
      <IconButton
        class="sidebar-toggle"
        id="chat-sidebar-toggle"
        icon={chatSidebarOpen ? "x" : "menu"}
        label={chatSidebarOpen ? "Close sidebar" : "Open sidebar"}
        aria-expanded={chatSidebarOpen}
        aria-controls="chat-sidebar"
        onclick={onToggleChatSidebar}
      />
    {/if}
    <a class="brand" href="/" aria-label="Cortex home">
      <NeuralMark size={18} />
      <span>Cortex</span>
    </a>
    {#if sectionLabel}
      <span class="crumb-sep" aria-hidden="true">/</span>
      <span class="crumb">{sectionLabel}</span>
    {/if}
  </div>

  <div class="right">
    {#if wsStatus === "reconnecting" || wsStatus === "disconnected"}
      <span
        class="ws-pill"
        class:ws-offline={wsStatus === "disconnected"}
        role="status"
        aria-live="polite"
        data-testid="ws-status-pill"
      >
        <span class="ws-dot" aria-hidden="true"></span>
        {wsStatus === "disconnected" ? "Offline" : "Reconnecting…"}
      </span>
    {/if}
    <BudgetBadge />
    {#if running > 0}
      <span class="live-pill"><Status tone="running" label="Running" dotOnly />{running} {running === 1 ? "agent" : "agents"} running</span>
    {/if}
    <button type="button" class="cmd" data-tour="search-bar" onclick={onOpenPalette} aria-label="Search or run a command" aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"}>
      <Icon name="search" size="sm" />
      <span class="cmd-text">Search</span>
      <kbd>{isMac ? "⌘K" : "Ctrl K"}</kbd>
    </button>
    <NotificationBell />
    <span class="inspector-btn-wrap">
      <IconButton
        icon="panel-right"
        data-tour="inspector-toggle"
        label={inspectorOpen ? "Hide ledger inspector" : inspectorAttention > 0 ? `Show ledger inspector (${inspectorAttention} pending)` : "Show ledger inspector"}
        aria-pressed={inspectorOpen}
        onclick={() => botInboxStore.toggleInspector()}
      />
      {#if !inspectorOpen && inspectorAttention > 0}
        <span class="attention-dot" aria-hidden="true"></span>
      {/if}
    </span>
    <IconButton icon={isDark ? "sun" : "moon"} label={isDark ? "Switch to light theme" : "Switch to dark theme"} onclick={onToggleTheme} />
  </div>
</header>

<style>
  .topbar {
    position: relative;
    z-index: var(--cortex-z-nav);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    height: 38px;
    padding: 0 12px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-canvas);
  }
  .left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .topbar :global(.sidebar-toggle) { margin-left: -4px; }
  /* The chat rail is a drawer below 1024px only; above it the rail is always shown. */
  @media (min-width: 1024px) { .topbar :global(.sidebar-toggle) { display: none; } }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    flex: none;
    min-height: 26px;
    padding: 0 4px;
    border-radius: var(--cortex-r-chip);
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--cortex-text);
    text-decoration: none;
  }
  .brand:hover { background: var(--cortex-surface-2); }
  .brand:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; }
  .crumb-sep {
    color: var(--cortex-line-strong);
    font-size: var(--cortex-t-sm);
    user-select: none;
  }
  .crumb {
    font-size: var(--cortex-t-sm);
    font-weight: 500;
    color: var(--cortex-text-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .right { margin-left: auto; display: flex; align-items: center; gap: 4px; flex: none; }
  .live-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px 2px 6px;
    border-radius: 999px;
    background: var(--cortex-surface-2);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    white-space: nowrap;
  }
  .ws-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px 2px 6px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--cortex-warn) 45%, transparent);
    background: var(--cortex-warn-tint);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-warn);
    white-space: nowrap;
  }
  .ws-pill.ws-offline {
    border-color: color-mix(in srgb, var(--cortex-bad) 45%, transparent);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
  }
  .ws-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: currentColor;
  }
  .cmd {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 26px;
    padding: 0 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font: 500 var(--cortex-t-xs) var(--cortex-font-ui);
    cursor: pointer;
    white-space: nowrap;
    transition: background var(--cortex-d-fast) ease, border-color var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .cmd:hover {
    background: var(--cortex-surface-2);
    border-color: var(--cortex-line-strong);
    color: var(--cortex-text);
  }
  .cmd:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; }
  kbd {
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    font-weight: 500;
    padding: 0 4px;
    border-radius: 4px;
    color: var(--cortex-text-3);
  }
  .inspector-btn-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .attention-dot {
    position: absolute;
    top: 4px;
    right: 4px;
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--cortex-warn);
    box-shadow: 0 0 0 1.5px var(--cortex-canvas);
    pointer-events: none;
  }
  @media (max-width: 900px) { .live-pill { display: none; } }
  @media (max-width: 640px) {
    .topbar { gap: 6px; padding: 0 8px; }
    .cmd-text, .crumb-sep, .crumb { display: none; }
    .brand span { display: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .cmd { transition: none; }
  }
</style>
