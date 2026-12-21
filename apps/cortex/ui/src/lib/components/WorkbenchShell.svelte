<script lang="ts">
  /**
   * App-wide 3-pane Orca-style workbench shell used by `+layout.svelte`:
   * - Persistent far-left `ActivityRail`
   * - Route-scoped left sidebar: Chats ONLY on `/chat`, Autonomics ONLY on `/autonomics`,
   *   and NO left sidebar on `/runs`, `/lab`, `/evals`, `/`, `/inbox`, `/settings`
   * - Full-height center pane for whichever route is active
   * - Collapsible right contextual `RunLedger` inspector
   */
  import type { Snippet } from "svelte";
  import { onMount } from "svelte";
  import { get } from "svelte/store";
  import { goto } from "$app/navigation";
  import { page } from "$app/stores";
  import ActivityRail from "$lib/components/ActivityRail.svelte";
  import ChatSessionList from "$lib/components/ChatSessionList.svelte";
  import AutonomicsSidebarList from "$lib/components/autonomics/AutonomicsSidebarList.svelte";
  import ChatLedgerInspector from "$lib/components/chat/ChatLedgerInspector.svelte";
  import { hasLeftSidebar } from "$lib/activity-rail.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { chatSidebarOpen } from "$lib/stores/chat-sidebar.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import {
    botWorkspaceInspectorContext,
    inspectedAutonomousRun,
    inspectedDelegation,
    requestedBotRightTab,
    unifiedChatInspectorCount,
  } from "$lib/stores/inspector-host.js";
  import {
    resolveLeftSidebarKind,
    resolveRightPaneVisibility,
    shouldClearBotInspectorContext,
  } from "$lib/workbench-route-state.js";

  interface Props {
    pathname: string;
    running?: number;
    children: Snippet;
  }

  let { pathname, running = 0, children }: Props = $props();

  const chat = $derived($chatStore);
  // Read `$page.url` directly so route transitions always sync left sidebar & right pane immediately.
  const activePathname = $derived($page.url.pathname || pathname);
  const activeSearch = $derived($page.url.search || "");
  const sidebarKind = $derived(resolveLeftSidebarKind(activePathname));
  const isChatRoute = $derived(sidebarKind === "chat");
  const isAutonomicsRoute = $derived(sidebarKind === "autonomics");
  const showSidebar = $derived(hasLeftSidebar(activePathname));
  const selectedAutonomicId = $derived(isAutonomicsRoute ? $page.url.searchParams.get("agentId")?.trim() || null : null);
  const selectedWorkerId = $derived(isAutonomicsRoute ? $page.url.searchParams.get("workerId")?.trim() || null : null);

  let drawerEl = $state<HTMLDivElement | null>(null);
  let wide = $state(true);
  let wideInspector = $state(true);
  const drawerOpen = $derived(showSidebar && $chatSidebarOpen && !wide);
  const inspectorOpen = $derived($botInboxStore.inspectorOpen);
  // Single Right-Pane Invariant: on /chat and /autonomics?agentId=..., the unified right-side
  // Inspector/Bot drawer lives inside ChatTraceDrawerHost so at most ONE right drawer ever renders.
  const rightPane = $derived(
    resolveRightPaneVisibility({
      pathname: activePathname,
      search: activeSearch,
      inspectorOpen,
      unifiedHostCount: $unifiedChatInspectorCount,
    }),
  );
  const showShellLedgerInspector = $derived(rightPane.showShellLedger);
  const inspectorDrawerOpen = $derived(showShellLedgerInspector && !wideInspector);

  // Clear stale Bot Workspace inspector context immediately when navigating away from a Bot.
  $effect(() => {
    if (shouldClearBotInspectorContext(activePathname, activeSearch)) {
      if (get(botWorkspaceInspectorContext) !== null) botWorkspaceInspectorContext.set(null);
      if (get(requestedBotRightTab) !== null) requestedBotRightTab.set(null);
      if (get(inspectedAutonomousRun) !== null) inspectedAutonomousRun.set(null);
      if (get(inspectedDelegation) !== null) inspectedDelegation.set(null);
    }
  });

  function selectSession(id: string) {
    void chatStore.selectSession(id);
    chatSidebarOpen.set(false);
    if (!activePathname.startsWith("/chat")) {
      void goto(`/chat?session=${encodeURIComponent(id)}`);
    }
  }

  onMount(() => {
    void chatStore.loadSessions().catch(() => {
      // Server unreachable: leave session list empty without throwing.
    });

    // Keep breakpoints in step with TopBar's `.sidebar-toggle` (1024px) and inspector dock (1280px).
    const mq = window.matchMedia("(min-width: 1024px)");
    const mqIns = window.matchMedia("(min-width: 1280px)");
    const sync = () => {
      wide = mq.matches;
      wideInspector = mqIns.matches;
      if (wide) chatSidebarOpen.set(false);
    };
    sync();
    if (get(botInboxStore).inspectorOpen) {
      if (wideInspector) {
        void botInboxStore.ensureLoaded();
      } else {
        botInboxStore.setInspectorOpen(false);
      }
    }
    mq.addEventListener("change", sync);
    mqIns.addEventListener("change", sync);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (get(chatSidebarOpen)) chatSidebarOpen.set(false);
        else if (!wideInspector && get(botInboxStore).inspectorOpen) botInboxStore.setInspectorOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      mq.removeEventListener("change", sync);
      mqIns.removeEventListener("change", sync);
      window.removeEventListener("keydown", onKey);
      chatSidebarOpen.set(false);
    };
  });

  $effect(() => {
    if (!drawerOpen || !drawerEl) return;
    drawerEl.querySelector<HTMLElement>("button, [href], input, [tabindex]:not([tabindex='-1'])")?.focus();
    return () => document.getElementById("chat-sidebar-toggle")?.focus();
  });
</script>

<div class="relative flex min-h-0 flex-1 overflow-hidden" data-testid="workbench-shell">
  <ActivityRail pathname={activePathname} {running} />

  {#if showSidebar}
    {#if drawerOpen}
      <button
        type="button"
        class="absolute inset-0 z-20 cursor-default border-0 bg-black/50 lg:hidden"
        aria-label="Close sidebar"
        tabindex="-1"
        onclick={() => chatSidebarOpen.set(false)}
      ></button>
    {/if}

    <div
      bind:this={drawerEl}
      id="chat-sidebar"
      data-testid="workbench-left-sidebar"
      data-sidebar-kind={sidebarKind}
      inert={!wide && !drawerOpen}
      role={drawerOpen ? "dialog" : undefined}
      aria-label={drawerOpen ? "Workspace sidebar" : undefined}
      aria-modal={drawerOpen ? "true" : undefined}
      class="absolute inset-y-0 left-0 z-drawer w-[256px] max-w-[85vw] overflow-hidden transition-transform duration-200 lg:static lg:z-auto lg:max-w-none lg:flex-shrink-0 lg:translate-x-0 {drawerOpen ? 'translate-x-0' : '-translate-x-full'}"
    >
      {#key sidebarKind}
        {#if isChatRoute}
          <ChatSessionList
            sessions={chat.sessions}
            activeSessionId={chat.activeSessionId}
            runningSessionId={chat.sending ? chat.activeSessionId : null}
            onSelectSession={selectSession}
          />
        {:else if isAutonomicsRoute}
          <AutonomicsSidebarList
            selectedAgentId={selectedAutonomicId}
            {selectedWorkerId}
            onSelect={() => chatSidebarOpen.set(false)}
          />
        {/if}
      {/key}
    </div>
  {/if}

  <main class="flex-1 overflow-hidden min-h-0 min-w-0">
    {@render children()}
  </main>

  {#if inspectorDrawerOpen}
    <button
      type="button"
      class="absolute inset-0 z-20 cursor-default border-0 bg-black/40"
      aria-label="Close ledger inspector"
      tabindex="-1"
      onclick={() => botInboxStore.setInspectorOpen(false)}
    ></button>
  {/if}

  {#if showShellLedgerInspector}
    <div
      data-testid="shell-ledger-inspector"
      data-right-pane="true"
      class={wideInspector
        ? "h-full min-h-0 flex-shrink-0"
        : "absolute inset-y-0 right-0 z-drawer h-full min-h-0 max-w-[88vw] shadow-xl"}
      role={inspectorDrawerOpen ? "dialog" : undefined}
      aria-label={inspectorDrawerOpen ? "RunLedger inspector" : undefined}
      aria-modal={inspectorDrawerOpen ? "true" : undefined}
    >
      <ChatLedgerInspector pathname={activePathname} onClose={() => botInboxStore.setInspectorOpen(false)} />
    </div>
  {/if}
</div>
