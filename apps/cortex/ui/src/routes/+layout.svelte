<script lang="ts">
  import "../app.css";
  import { page } from "$app/stores";
  import { goto } from "$app/navigation";
  import { onMount, onDestroy, setContext } from "svelte";
  import { get } from "svelte/store";
  import ToastContainer from "$lib/components/ToastContainer.svelte";
  import ConfirmHost from "$lib/components/ConfirmHost.svelte";
  import CommandPalette from "$lib/components/CommandPalette.svelte";
  import OnboardingModal from "$lib/components/OnboardingModal.svelte";
  import WhatsNewModal from "$lib/components/WhatsNewModal.svelte";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import { aboutVersionsOf } from "$lib/settings-page.js";
  import {
    normalizeVersion,
    onboardingCompletePatch,
    firstRunBaselinePatch,
    resolveFirstRunModal,
    whatsNewDismissPatch,
    type FirstRunModalKind,
  } from "$lib/first-run.js";
  import { chatSidebarOpen } from "$lib/stores/chat-sidebar.js";
  import { commandPalette } from "$lib/stores/command-palette.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { runEndToast } from "$lib/run-toast.js";
  import { pendingApprovals, refreshApprovals, startApprovalWatcher } from "$lib/stores/approval-watcher.js";
  import { pendingInteractions, refreshInteractions, startInteractionWatcher } from "$lib/stores/interaction-watcher.js";
  import { refreshProcesses, startProcessWatcher } from "$lib/stores/process-watcher.js";
  import { notifyRunEnd, setNotificationNavigator, startDesktopNotifier } from "$lib/stores/desktop-notifier.js";
  import { settings, type CortexSettings } from "$lib/stores/settings.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { createResourceSyncHandler } from "$lib/resource-sync.js";
  import { markBotSessionRead, recordBotRunReportFrame } from "$lib/stores/bot-report-notifications.js";
  import { opOffersStore, parseOfferWsMessage } from "$lib/stores/op-offers.js";
  import { startBudgets } from "$lib/stores/budget-start.js";
  import { refreshBudgets } from "$lib/stores/budget-watcher.js";
  import { BUDGET_ALERT_TYPE } from "$lib/budgets.js";
  import { createWsClient } from "$lib/stores/ws-client.js";
  import { canonicalRunsStore } from "$lib/stores/canonical-runs.js";
  import { createAgentStore, beaconDeskRunLabel } from "$lib/stores/agent-store.js";
  import { createStageStore } from "$lib/stores/stage-store.js";
  import type { AgentStore } from "$lib/stores/agent-store.js";
  import type { StageStore } from "$lib/stores/stage-store.js";
  import { applyMotion } from "$lib/motion.js";
  import { resolveTheme, toggledTheme, type ResolvedTheme } from "$lib/theme.js";
  import TopBar from "$lib/components/TopBar.svelte";
  import WorkbenchShell from "$lib/components/WorkbenchShell.svelte";
  import StatusBar from "$lib/components/StatusBar.svelte";
  import { needsYouByRun, runningCount } from "$lib/beacon-board.js";
  import { CORTEX_DEFAULT_MAX_ITERATIONS } from "$lib/chat-quickbar.js";

  let { children } = $props();

  const agentStore: AgentStore = createAgentStore();
  const stageStore: StageStore = createStageStore();

  setContext("agentStore", agentStore);
  setContext("stageStore", stageStore);

  let wsUnsub: (() => void) | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let stopApprovalWatcher: (() => void) | null = null;
  let stopInteractionWatcher: (() => void) | null = null;
  let stopProcessWatcher: (() => void) | null = null;
  let stopDesktopNotifier: (() => void) | null = null;
  // Spend budgets: state, alerts, and the "override once" flow for a refused start (lib/stores/budget-start.ts).
  // Started here, not in onMount: a store created by a child (the run view's) keeps the `fetch` it saw at
  // creation, and children are created before this layout's onMount runs. This layout is client-only (ssr = false).
  const stopBudgets = startBudgets();
  const wsClient = createWsClient("/ws/live/cortex-broadcast");
  const wsStatus = wsClient.status;

  let isDark = $state(true);
  let currentVersion = $state<string | null>(null);
  let activeFirstRunModal = $state<FirstRunModalKind>(null);

  function openOnboardingModal() {
    activeFirstRunModal = "onboarding";
  }

  function openWhatsNewModal() {
    activeFirstRunModal = "whats-new";
  }

  function completeOnboarding() {
    activeFirstRunModal = null;
    settings.save(onboardingCompletePatch(currentVersion));
  }

  function startChatFromOnboarding() {
    completeOnboarding();
    void goto("/chat");
  }

  function dismissWhatsNew() {
    activeFirstRunModal = null;
    settings.save(whatsNewDismissPatch(currentVersion));
  }

  /** Paint a resolved theme: `html.dark` switches the token layer in app.css. */
  function applyTheme(theme: ResolvedTheme) {
    isDark = theme === "dark";
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("dark", isDark);
      document.documentElement.setAttribute("data-theme", theme);
    }
  }

  /** Top-bar switch: pin the opposite of what is showing (the settings subscription paints it). */
  function toggleTheme() {
    settings.save({ theme: toggledTheme(isDark ? "dark" : "light") });
  }

  function handleGlobalKeydown(e: KeyboardEvent) {
    // Command palette: always available (even from inputs). Use `code` so layout/locale match physical K.
    if ((e.metaKey || e.ctrlKey) && e.code === "KeyK") {
      e.preventDefault();
      commandPalette.toggle();
      return;
    }
    const tag = (e.target as HTMLElement)?.tagName?.toLowerCase();
    const isInput =
      tag === "input" || tag === "textarea" || tag === "select" || (e.target as HTMLElement)?.isContentEditable;
    if (isInput) return;
    // R — go to Beacon and focus input bar (defer so +page / BottomInputBar can bind)
    if (e.key === "r" || e.key === "R") {
      e.preventDefault();
      const fireFocus = () =>
        window.dispatchEvent(new CustomEvent("cortex:focus-input"));
      if (get(page).url.pathname !== "/") {
        void goto("/").then(() => {
          requestAnimationFrame(() => setTimeout(fireFocus, 50));
        });
      } else {
        // Same route: allow Svelte to flush (e.g. empty beacon) before Beacon focuses input
        requestAnimationFrame(() => setTimeout(fireFocus, 50));
      }
    }
  }

  function refreshAgentsSoon() {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    void agentStore.refresh();
  }

  onMount(() => {
    settings.init(); // warm up from localStorage before any submitPrompt call
    // Hydrate preferences from /api/preferences and real version from /api/health before deciding first-run modal.
    void Promise.all([
      settings.ready(),
      fetch(`${CORTEX_SERVER_URL}/api/health`)
        .then((res) => (res.ok ? res.json() : null))
        .then((body) => normalizeVersion(aboutVersionsOf(body).cortex))
        .catch(() => null),
    ]).then(([synced, version]) => {
      currentVersion = version;
      const firstRun = {
        seenOnboarding: synced.seenOnboarding,
        lastSeenVersion: synced.lastSeenVersion,
        currentVersion: version,
        hydrated: true,
      } as const;
      if (activeFirstRunModal === null) activeFirstRunModal = resolveFirstRunModal(firstRun);
      // An onboarded desk with no recorded version gets the running one, so What's new cannot reopen every load.
      const baseline = firstRunBaselinePatch(firstRun);
      if (baseline) settings.save(baseline);
    });

    // Settings · Appearance: keep the theme and html[data-motion] in step with
    // the saved choices; "Follow the system setting" also tracks OS changes.
    const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
    let themeSetting: CortexSettings["theme"] = settings.get().theme;
    const paintTheme = () => applyTheme(resolveTheme(themeSetting, darkQuery.matches));
    const stopMotion = settings.subscribe((v) => {
      themeSetting = v.theme;
      paintTheme();
      applyMotion(document.documentElement, v.motion);
    });
    darkQuery.addEventListener("change", paintTheme);

    stageStore.setNavigate((path) => goto(path));
    // Durable-HITL: app-wide interactive approval toasts (Approve/Deny).
    stopApprovalWatcher = startApprovalWatcher();
    // Durable-HITL: app-wide `request_user_input` polling (feeds the Runs "Waiting on you" strip).
    stopInteractionWatcher = startInteractionWatcher();
    // Background processes: WS-driven live projection for FloatingRunningPill (zero polling).
    stopProcessWatcher = startProcessWatcher();
    const stopCanonicalSync = agentStore.subscribe((nodes) => {
      if (nodes.length === 0) return;
      canonicalRunsStore.hydrateFromRunRows(
        nodes.map((n) => ({
          runId: n.runId,
          agentId: n.agentId,
          status: n.runStatus ?? n.state,
          startedAt: n.connectedAt,
          ...(n.runStatus && n.runStatus !== "live" && n.lastEventAt >= n.connectedAt
            ? { durationMs: n.lastEventAt - n.connectedAt }
            : {}),
          tokensUsed: n.tokensUsed,
          iterationCount: n.loopIteration,
          costUsd: n.cost,
          ...(n.costComplete !== undefined ? { costComplete: n.costComplete } : {}),
        })),
      );
    });
    setNotificationNavigator((href) => void goto(href));
    stopDesktopNotifier = startDesktopNotifier();
    window.addEventListener("keydown", handleGlobalKeydown);
    window.addEventListener("cortex:toggle-theme", toggleTheme as EventListener);
    window.addEventListener("cortex:open-onboarding", openOnboardingModal as EventListener);
    window.addEventListener("cortex:open-whats-new", openWhatsNewModal as EventListener);
    window.addEventListener("focus", refreshAgentsSoon);
    window.addEventListener("online", refreshAgentsSoon);
    document.addEventListener("visibilitychange", refreshAgentsSoon);

    const resourceSync = createResourceSyncHandler({
      debounceMs: 120,
      handlers: {
        settings: () => void settings.syncFromServer(),
        runs: () => refreshAgentsSoon(),
        inbox: () => void botInboxStore.refresh(),
        autonomics: () => void autonomicsStore.refresh(),
        "bot-workers": () => void autonomicsStore.refresh(),
        chat: () => void chatStore.refreshActive(),
        approvals: () => void refreshApprovals(),
        interactions: () => void refreshInteractions(),
        budgets: () => void refreshBudgets(),
        processes: () => void refreshProcesses(),
      },
      onEvent: (event) => {
        if (
          event.resource === "chat" &&
          (event.action === "turn-started" || event.action === "peer-wake" || event.action === "worker-wake")
        ) {
          const activeSid = get(chatStore).activeSessionId;
          if (activeSid && (!event.id || event.id === activeSid)) {
            void chatStore.resumeActiveTurn(activeSid);
          }
        }
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("cortex:resource-changed", { detail: event }));
        }
      },
    });

    let sawWsDisconnect = false;
    const offWsStatus = wsStatus.subscribe((status) => {
      if (status === "reconnecting" || status === "disconnected") {
        sawWsDisconnect = true;
      } else if (status === "connected" && sawWsDisconnect) {
        sawWsDisconnect = false;
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("cortex:ws-reconnected"));
        }
      }
    });

    const offOpenSession = chatStore.subscribe((s) => markBotSessionRead(s.activeSessionId));
    wsUnsub = wsClient.onMessage((raw) => {
      recordBotRunReportFrame(raw, get(chatStore).activeSessionId);
      if (resourceSync.handle(raw)) return;
      const offerMsg = parseOfferWsMessage(raw);
      if (offerMsg) {
        opOffersStore.upsert(offerMsg);
        return;
      }
      const msg = raw as {
        agentId?: string;
        runId?: string;
        type?: string;
        sessionId?: string;
        payload?: Record<string, unknown>;
      };
      if (!msg?.agentId || !msg.runId || !msg.type) return;
      canonicalRunsStore.reconcileEvent({
        type: msg.type,
        runId: msg.runId,
        agentId: msg.agentId,
        payload: msg.payload,
      });
      // A new budget alert: re-read the budgets (toast + banner); it is not an agent event.
      if (msg.type === BUDGET_ALERT_TYPE) {
        void refreshBudgets();
        return;
      }

      agentStore.handleLiveMessage({
        agentId: msg.agentId,
        runId: msg.runId,
        type: msg.type,
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        payload: msg.payload ?? {},
      });

      const agents = get(agentStore);
      const node = agents.find((a) => a.runId === msg.runId);

      // Toasts for key lifecycle events
      if (msg.type === "AgentConnected") {
        stageStore.handleAgentConnected(
          node ??
            ({
              agentId: msg.agentId!,
              runId: msg.runId!,
              name: beaconDeskRunLabel({
                agentId: msg.agentId!,
                runId: msg.runId!,
              }),
              state: "running",
              entropy: 0,
              loopIteration: 0,
              reasoningSteps: 0,
              maxIterations: CORTEX_DEFAULT_MAX_ITERATIONS,
              tokensUsed: 0,
              cost: 0,
              connectedAt: Date.now(),
              lastEventAt: Date.now(),
            } as import("$lib/stores/agent-store.js").AgentNode),
          agents.length,
        );
        toast.connection(
          `${(node?.name ?? msg.agentId!).slice(0, 28)} connected`,
          "Agent is streaming to Cortex",
          { label: "View run", href: `/run/${msg.runId}` },
        );
      } else {
        // One toast per run (keyed), carrying the run's error on a failure (run-toast.ts).
        const end = runEndToast({
          type: msg.type,
          runId: msg.runId,
          name: node?.name ?? msg.agentId.slice(0, 20),
          payload: msg.payload ?? {},
        });
        if (end) {
          toast[end.kind](end.title, end.message, { label: "View run", href: end.href }, end.key);
          notifyRunEnd(end); // desktop notification when Cortex is in the background (desktop-notify.ts)
        }
      }
    });

    // Palette commands are registered once, by CommandPalette (lib/palette-commands.ts).

    // Safety-net reconciliation so deletes/new runs reflect without manual reload
    // even if a WS message is missed during navigation transitions.
    refreshTimer = setInterval(() => {
      void agentStore.refresh();
    }, 5000);

    return () => {
      stopMotion();
      stopCanonicalSync();
      darkQuery.removeEventListener("change", paintTheme);
      window.removeEventListener("keydown", handleGlobalKeydown);
      window.removeEventListener("cortex:toggle-theme", toggleTheme as EventListener);
      window.removeEventListener("cortex:open-onboarding", openOnboardingModal as EventListener);
      window.removeEventListener("cortex:open-whats-new", openWhatsNewModal as EventListener);
      window.removeEventListener("focus", refreshAgentsSoon);
      window.removeEventListener("online", refreshAgentsSoon);
      document.removeEventListener("visibilitychange", refreshAgentsSoon);
      wsUnsub?.();
      wsUnsub = null;
      offWsStatus();
      offOpenSession();
      resourceSync.dispose();
      stopApprovalWatcher?.();
      stopApprovalWatcher = null;
      stopInteractionWatcher?.();
      stopInteractionWatcher = null;
      stopProcessWatcher?.();
      stopProcessWatcher = null;
      stopDesktopNotifier?.();
      stopDesktopNotifier = null;
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
    };
  });

  onDestroy(() => {
    stopBudgets();
    wsClient.close();
    agentStore.destroy();
  });
</script>

<div class="h-screen w-screen flex flex-col overflow-hidden bg-canvas text-text">
  <TopBar
    pathname={$page.url.pathname}
    running={runningCount($agentStore, needsYouByRun($agentStore, $pendingApprovals, $pendingInteractions))}
    wsStatus={$wsStatus}
    {isDark}
    onToggleTheme={toggleTheme}
    onOpenPalette={() => commandPalette.open()}
    chatSidebarOpen={$chatSidebarOpen}
    onToggleChatSidebar={() => chatSidebarOpen.update((v) => !v)}
  />

  <WorkbenchShell
    pathname={$page.url.pathname}
    running={runningCount($agentStore, needsYouByRun($agentStore, $pendingApprovals, $pendingInteractions))}
  >
    {@render children()}
  </WorkbenchShell>

  <StatusBar
    wsStatus={$wsStatus}
    running={runningCount($agentStore, needsYouByRun($agentStore, $pendingApprovals, $pendingInteractions))}
  />
</div>

<CommandPalette />
{#if activeFirstRunModal === "onboarding"}
  <OnboardingModal onComplete={completeOnboarding} onStartChat={startChatFromOnboarding} />
{:else if activeFirstRunModal === "whats-new"}
  <WhatsNewModal version={currentVersion} onDismiss={dismissWhatsNew} />
{/if}
<ToastContainer />
<ConfirmHost />
