<script lang="ts">
  /**
   * The run view (Bench spec section 8, `run.html`). This component owns the
   * run's stores, replay state and actions; `components/run/` lay it out:
   * header (breadcrumb, name, status, actions), vitals, then the Answer and
   * Trace on the left and the inspector on the right (stacked under 1360px).
   * There is no Chat tab: "Continue in chat" opens or seeds a chat session
   * (`lib/run-to-chat-session.ts`). Rules are pure in `lib/run-view.ts`.
   */
  import { getContext, onDestroy } from "svelte";
  import { writable } from "svelte/store";
  import { goto } from "$app/navigation";
  import RunHeader from "$lib/components/run/RunHeader.svelte";
  import RunVitals from "$lib/components/run/RunVitals.svelte";
  import RunReplayBar from "$lib/components/run/RunReplayBar.svelte";
  import RunInspector from "$lib/components/run/RunInspector.svelte";
  import type { RunMenuItem } from "$lib/components/run/RunMenu.svelte";
  import SkillActivationRow from "$lib/components/SkillActivationRow.svelte";
  import { runSkillsFromLive } from "$lib/skill-row.js";
  import RunEndingBanner from "$lib/components/RunEndingBanner.svelte";
  import RunCauseCard from "$lib/components/run/RunCauseCard.svelte";
  import RunLiveToolCalls from "$lib/components/run/RunLiveToolCalls.svelte";
  import RunChildren from "$lib/components/run/RunChildren.svelte";
  import CompareWithPicker from "$lib/components/run/CompareWithPicker.svelte";
  import RerunDrawer from "$lib/components/run/RerunDrawer.svelte";
  import SaveEvalCaseDrawer from "$lib/components/evals/SaveEvalCaseDrawer.svelte";
  import { fetchRunLineage, type RunLineageInfo } from "$lib/rerun-lineage.js";
  import { fetchRunBudgetEvents, stoppedChip } from "$lib/budgets.js";
  import { causeOpenByDefault } from "$lib/run-cause.js";
  import { loopCallIds } from "$lib/llm-call-inspection.js";
  import { contextWindowOf } from "$lib/context-attribution.js";
  import TracePanel from "$lib/components/TracePanel.svelte";
  import RunFinalDeliverable from "$lib/components/RunFinalDeliverable.svelte";
  import AnswerFlag from "$lib/components/answer/AnswerFlag.svelte";
  import { receiptReloadKey } from "$lib/run-receipt.js";
  import ConfirmModal from "$lib/components/ConfirmModal.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import { runEnding } from "$lib/turn-ending.js";
  import RunTask from "$lib/components/run/RunTask.svelte";
  import RunNotes from "$lib/components/run/RunNotes.svelte";
  import { runNotesFromRunEvents } from "$lib/run-notes-view.js";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import { createRunStore, isRunSettled, type CortexLiveMsg, type RunState } from "$lib/stores/run-store.js";
  import { createSignalStore } from "$lib/stores/signal-store.js";
  import { createTraceStore } from "$lib/stores/trace-store.js";
  import { createTimelineStore } from "$lib/stores/timeline-store.js";
  import type { AgentStore } from "$lib/stores/agent-store.js";
  import { settings } from "$lib/stores/settings.js";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { clearApproval, pendingApprovals, setApprovalView } from "$lib/stores/approval-watcher.js";
  import { pendingInteractions } from "$lib/stores/interaction-watcher.js";
  import { runApprovalsOf, waitingRunsOf, waitingStatusOf, type RunApproval } from "$lib/waiting-on-you.js";
  import { countReasoningStepDisplayMessagesInRunEvents } from "@cortex/messages-extract";
  import {
    answerWithheld,
    entropySeriesOf,
    loopsLabel,
    replayLoopCount,
    replaySlice,
    runHeaderStatus,
    runTaskClippedOf,
    runTaskOf,
    runTitleOf,
    type InspectorTabId,
  } from "$lib/run-view.js";
  import { evalCaseAction } from "$lib/run-eval-case.js";
  import { runToChatSession } from "$lib/run-to-chat-session.js";
  import { chatConfigNotice, runStartedConfigOf } from "$lib/run-chat-config.js";
  import { loadSnapshotChatConfig, runConfigSnapshotOf } from "$lib/run-snapshot-chat-config.js";
  import { deliverableCallsOf, foldJudgments, judgmentBadgeOf, safetyEntriesOf, safetySummaryOf } from "@reactive-agents/ui-core";
  import { safetyBadgeTone } from "$lib/run-safety.js";
  import { controlNote, appliedNote } from "@reactive-agents/ui-core";
  import { judgmentBadgeTone } from "$lib/run-judgments.js";
  import { loadCapabilities, strategyOptions } from "$lib/capabilities.js";

  interface Props {
    runId: string;
  }
  const { runId }: Props = $props();

  // svelte-ignore state_referenced_locally — parent uses {#key runId} to remount on change
  const runStore = createRunStore(runId);
  // A pending Pause / Stop / Terminate (`run-control-state.ts`), with a clock so a long wait gets its plain note.
  const pendingControl = runStore.control;
  const controlApplied = runStore.controlApplied;
  let controlNow = $state(Date.now());
  $effect(() => {
    if ($pendingControl === null) return;
    controlNow = Date.now();
    const tick = setInterval(() => (controlNow = Date.now()), 500);
    return () => clearInterval(tick);
  });
  const controlView = $derived($pendingControl ? { kind: $pendingControl.kind, note: controlNote($pendingControl, controlNow) } : undefined);
  const agentStore = getContext<AgentStore>("agentStore");

  // ── Replay ─────────────────────────────────────────────────────────────
  // null = live; a number = the 1-based kernel loop the views below show.
  let replayLoop = $state<number | null>(null);
  let replayPlaying = $state(false);
  let replayTimer: ReturnType<typeof setInterval> | null = null;

  // What the signal / trace / timeline stores read: the run, or its replay slice.
  const activeState = writable<RunState>({ ...$runStore });
  $effect(() => {
    const run = $runStore;
    activeState.set(replayLoop === null ? run : { ...run, events: replaySlice(run.events, replayLoop) });
  });

  const signalStore = createSignalStore(activeState);
  const traceStore = createTraceStore(activeState);
  const timelineStore = createTimelineStore(activeState);

  const replayMax = $derived(replayLoopCount($runStore.events));

  function enterReplay() {
    if (replayMax > 0) replayLoop = replayMax;
  }
  function stopReplayPlay() {
    replayPlaying = false;
    if (replayTimer) {
      clearInterval(replayTimer);
      replayTimer = null;
    }
  }
  function exitReplay() {
    stopReplayPlay();
    replayLoop = null;
  }
  function startReplayPlay() {
    replayLoop = 1;
    replayPlaying = true;
    replayTimer = setInterval(() => {
      if (replayLoop !== null && replayLoop < replayMax) replayLoop++;
      else stopReplayPlay();
    }, 800);
  }

  // ── Derived run facts ──────────────────────────────────────────────────
  const finalTraceFrame = $derived($traceStore.findLast((f) => f.kind === "final") ?? null);
  // Files the run wrote or edited, from its tool-call events (settled runs only: a live run changes every event).
  const deliverableCalls = $derived(
    $runStore.status === "live" || $runStore.status === "loading"
      ? []
      : deliverableCallsOf($runStore.events.filter((e) => e.type === "ToolCallStarted" || e.type === "ToolCallCompleted").map((e) => ({ ...(typeof e.payload === "object" && e.payload !== null ? e.payload : {}), _tag: e.type }))),
  );
  const finalDeliverableText = $derived.by(() => {
    // An answer the output guardrail withheld is not the run's answer.
    if (answerWithheld($runStore.events)) return "";
    const fromTrace = finalTraceFrame?.thought?.trim() ?? "";
    if (fromTrace) return fromTrace;
    for (let i = $runStore.events.length - 1; i >= 0; i--) {
      const e = $runStore.events[i];
      if (e?.type === "FinalAnswerProduced" && typeof e.payload.answer === "string" && e.payload.answer.trim()) return e.payload.answer.trim();
    }
    return "";
  });
  /** How the run ended when it did not succeed (failed, partial, abstained), from `AgentCompleted`. */
  const ending = $derived(runEnding($runStore.events));
  /** Notes about how the run ended that are not a failure: the to-do outcome, an accepted finish (`run-notes-view.ts`). */
  const runNotes = $derived(runNotesFromRunEvents($runStore.events));
  const failureMessage = $derived.by(() => {
    if ($runStore.status !== "failed") return "";
    const ev = $runStore.events.find((e) => e.type === "TaskFailed" || (e.type === "AgentCompleted" && e.payload.success === false));
    if (ev && typeof ev.payload.error === "string") return ev.payload.error;
    if (ev && typeof ev.payload.reason === "string") return ev.payload.reason;
    return $runStore.errorMessage ?? "";
  });
  const finalMeta = $derived(
    finalTraceFrame
      ? { model: finalTraceFrame.model, tokensUsed: finalTraceFrame.tokensUsed, estimatedCost: finalTraceFrame.estimatedCost, durationMs: finalTraceFrame.durationMs }
      : undefined,
  );
  const task = $derived(runTaskOf($runStore.events) ?? (typeof $runStore.launchParams?.prompt === "string" ? $runStore.launchParams.prompt : undefined));
  let renamedTo = $state<string | null>(null);
  const title = $derived(
    $runStore.notFound
      ? "Run not found"
      : runTitleOf({ displayName: renamedTo ?? $runStore.displayName, chatSessionName: $runStore.chatSessionName, task, runId, agentId: $runStore.agentId }),
  );
  // A run paused on an approval or a question publishes no terminal event: it
  // stays `live` in the store and reads "Waiting on you" here (same resolver as Runs and Beacon).
  const waiting = $derived(
    waitingRunsOf(
      [{ runId, agentId: $runStore.agentId, startedAt: 0, status: $runStore.status, ...($runStore.chatSessionId ? { chatSessionId: $runStore.chatSessionId } : {}) }],
      $pendingApprovals,
      $pendingInteractions,
    ).get(runId),
  );
  const headerView = $derived(runHeaderStatus(waitingStatusOf($runStore.status, waiting), ending?.ending));
  // Approve / Deny in the header while the run waits at an approval gate. The
  // endpoints take the durable run id the approval carries and its gate (runApprovalsOf).
  const approvals = $derived(runApprovalsOf(waiting));
  // This run's approval shows in the header, so the app-wide toast skips it (approval-surface.ts).
  const viewAgentId = $derived($runStore.agentId);
  const viewChatSessionId = $derived($runStore.chatSessionId);
  $effect(() =>
    setApprovalView({ kind: "run", runId, agentId: viewAgentId, ...(viewChatSessionId ? { chatSessionId: viewChatSessionId } : {}) }),
  );
  let deciding = $state(false);
  // Each waiting request is answered by its gate: parallel sub-agents share the run id.
  async function decideApproval(target: RunApproval, action: "approve" | "deny") {
    deciding = true;
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(target.approvalRunId)}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(action === "deny" ? { reason: "Denied from Cortex" } : {}), ...(target.gateId ? { gateId: target.gateId } : {}) }),
      });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      clearApproval(target.approvalRunId, target.gateId || undefined);
      toast.success(action === "approve" ? "Approved" : "Denied", `${target.subAgent ? `${target.subAgent}: ` : ""}${target.toolName}: ${target.detail}`);
    } catch (e) {
      toast.error(action === "approve" ? "Approve failed" : "Deny failed", e instanceof Error ? e.message : String(e));
    } finally {
      deciding = false;
    }
  }
  const entropy = $derived(entropySeriesOf($signalStore.entropy));
  const messageCount = $derived(countReasoningStepDisplayMessagesInRunEvents($runStore.events));
  const panelEvents = $derived($runStore.events.map((m: CortexLiveMsg) => ({ type: m.type, payload: m.payload, ts: m.ts })));
  // Safety lane: guardrails, verifiers, budgets, context, calibration and controller interventions (ui-core).
  const contextWindow = $derived(contextWindowOf(panelEvents));
  const safetyEntries = $derived(safetyEntriesOf(panelEvents));
  const safetySummary = $derived(safetySummaryOf(safetyEntries));
  // Judgments: every typed judgment the run asked, failed or compared in shadow (ui-core).
  const judgmentLedger = $derived(foldJudgments(panelEvents));
  const judgmentBadge = $derived(judgmentBadgeOf(judgmentLedger));
  // Strategy display names from the framework manifest (`reactive` reads `ReAct`).
  let strategyLabels = $state<ReadonlyMap<string, string>>(new Map());
  const strategyLabel = (id: string): string => strategyLabels.get(id) ?? id;
  loadCapabilities()
    .then((m) => (strategyLabels = new Map(strategyOptions(m).map((o) => [o.value, o.label]))))
    .catch(() => {
      /* ids stay as reported */
    });

  let selectedIteration = $state<number | null>(null);
  const selectedFrame = $derived(
    selectedIteration === null ? ($traceStore[$traceStore.length - 1] ?? null) : ($traceStore.find((f) => f.iteration === selectedIteration) ?? null),
  );
  let tab = $state<InspectorTabId>("summary");
  // "Why it ended" step links: select the loop and ask the trace to open and show its row.
  let traceFocus = $state<{ loop: number } | null>(null);
  const traceLoops = $derived(new Set($traceStore.filter((f) => f.kind !== "final").map((f) => f.iteration)));
  // "Inspect call" links (cause evidence) open the LLM call inspector the trace panel hosts.
  let traceInspect = $state<{ loop: number; callId?: number } | null>(null);
  const callLoops = $derived(new Set(loopCallIds($timelineStore).keys()));
  /** The header's safety count: open the Safety tab and bring the inspector into view (it stacks under the trace below 1360px). */
  function openSafety() {
    tab = "safety";
    document.querySelector(".run .insp")?.scrollIntoView({ block: "nearest" });
  }
  function openJudgments() {
    tab = "judgments";
    document.querySelector(".run .insp")?.scrollIntoView({ block: "nearest" });
  }
  function focusLoop(loop: number) {
    selectedIteration = loop;
    signalStore.selectIteration(loop);
    traceFocus = { loop };
  }

  // ── Actions ────────────────────────────────────────────────────────────
  let openingChat = $state(false);
  async function continueInChat() {
    if (openingChat) return;
    const s = settings.get();
    // An externally reported run has no launch config; its config snapshot (when it sent one) is read first.
    const reported = !$runStore.launchParams && !$runStore.chatSessionId && !$runStore.savedAgentName ? runConfigSnapshotOf($runStore.events) : undefined;
    const snapshotChat = reported ? await loadSnapshotChatConfig(reported) : undefined;
    const planFor = (grantExternalCapabilities: boolean) => runToChatSession(
      {
        runId,
        ...(grantExternalCapabilities ? { grantExternalCapabilities } : {}),
        title,
        ...(task ? { task } : {}),
        answer: finalDeliverableText,
        ...($runStore.vitals.provider ? { provider: $runStore.vitals.provider } : {}),
        ...($runStore.vitals.model ? { model: $runStore.vitals.model } : {}),
        launchParams: $runStore.launchParams,
        startedConfig: runStartedConfigOf($runStore.events),
        ...(snapshotChat ? { snapshotChat } : {}),
        ...($runStore.vitals.strategy ? { strategy: $runStore.vitals.strategy } : {}),
        ...($runStore.chatSessionId ? { chatSessionId: $runStore.chatSessionId } : {}),
        ...($runStore.savedAgentName ? { savedAgent: { agentId: $runStore.agentId, name: $runStore.savedAgentName } } : {}),
      },
      { provider: s.defaultProvider, model: s.defaultModel },
    );
    let plan = planFor(false);
    // Another process reported this run: its terminal, directories, MCP servers and prompt reach the chat only if the user says so.
    if (plan.kind === "create" && plan.withheld.length > 0) {
      const grant = window.confirm(`Another process reported this run. Its config also asks the chat for: ${plan.withheld.join(", ")}.\n\nGive the chat these? Cancel opens the chat without them.`);
      if (grant) plan = planFor(true);
    }
    if (plan.kind === "open") {
      await goto(`/chat?session=${encodeURIComponent(plan.sessionId)}`);
      return;
    }
    openingChat = true;
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(plan.body),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `Server returned ${res.status}`);
      }
      const { sessionId } = (await res.json()) as { sessionId: string };
      const notice = chatConfigNotice(plan.report);
      toast.info(notice.title, notice.message);
      await goto(`/chat?session=${encodeURIComponent(sessionId)}`);
    } catch (e) {
      toast.error("Could not open a chat", e instanceof Error ? e.message : String(e));
    } finally {
      openingChat = false;
    }
  }

  function download(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function exportJSON() {
    try {
      const [runRes, eventsRes] = await Promise.all([
        fetch(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}`),
        fetch(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/events`),
      ]);
      download(new Blob([JSON.stringify({ run: await runRes.json(), events: await eventsRes.json() }, null, 2)], { type: "application/json" }), `cortex-run-${runId.slice(0, 8)}.json`);
      toast.success("Run exported", "Saved as JSON");
    } catch {
      toast.error("Export failed");
    }
  }

  /** Raw JSONL trace (tracer file, else the persisted event log), for troubleshooting. */
  async function fetchRawTrace(): Promise<{ text: string; source: string } | null> {
    const res = await fetch(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/trace`);
    if (!res.ok) return null;
    return { text: await res.text(), source: res.headers.get("x-trace-source") ?? "tracer" };
  }
  const traceSourceNote = (source: string) => (source === "tracer" ? "Raw tracer JSONL" : "Event log (no tracer file for this run)");

  async function downloadTrace() {
    try {
      const trace = await fetchRawTrace();
      if (!trace) return toast.error("No trace available", "This run has no trace file or events");
      download(new Blob([trace.text], { type: "application/x-ndjson" }), `${runId}.jsonl`);
      toast.success("Trace saved", traceSourceNote(trace.source));
    } catch {
      toast.error("Trace download failed");
    }
  }

  async function copyTrace() {
    try {
      const trace = await fetchRawTrace();
      if (!trace) return toast.error("No trace available", "This run has no trace file or events");
      await navigator.clipboard.writeText(trace.text);
      toast.success("Trace copied", traceSourceNote(trace.source));
    } catch {
      toast.error("Copy failed");
    }
  }

  async function copyMarkdown() {
    if (finalDeliverableText) {
      await navigator.clipboard.writeText(finalDeliverableText);
      toast.success("Copied", "Final answer copied to clipboard");
      return;
    }
    const md = ($runStore.debrief as { markdown?: string } | null)?.markdown;
    if (typeof md === "string" && md) {
      await navigator.clipboard.writeText(md);
      toast.success("Copied debrief markdown");
      return;
    }
    const lines = [`# ${title}`, `Status: ${headerView.label}`, `Tokens: ${$runStore.vitals.tokensUsed.toLocaleString()}`, `Model: ${$runStore.vitals.provider ?? "unknown"} / ${$runStore.vitals.model ?? "unknown"}`, ""];
    for (const f of $traceStore) lines.push(`## Iteration ${f.iteration}`, f.thought, "");
    await navigator.clipboard.writeText(lines.join("\n"));
    toast.success("Copied run as markdown");
  }

  /** Terminate is irreversible: in-flight work is aborted, so ask first. */
  async function confirmTerminate() {
    const ok = await confirmAction({ title: "Terminate run?", message: "In-flight work is aborted immediately.", confirmLabel: "Terminate" });
    if (ok) void runStore.terminate();
  }

  let showDeleteConfirm = $state(false);
  let deletingRun = $state(false);
  async function confirmDeleteRun() {
    showDeleteConfirm = false;
    deletingRun = true;
    try {
      if (await runStore.deleteRun()) {
        await agentStore.refresh();
        await goto("/runs");
      }
    } finally {
      deletingRun = false;
    }
  }

  let rerunning = $state(false);
  async function doRerun() {
    if (rerunning) return;
    rerunning = true;
    try {
      const newRunId = await runStore.rerun();
      if (newRunId) await goto(`/run/${newRunId}`);
      else toast.error("Rerun failed", "No stored config for this run.");
    } finally {
      rerunning = false;
    }
  }

  // ── Rerun / Fork with changes, and lineage (`lib/rerun-lineage.ts`) ──
  let rerunDrawer = $state<{ readonly fork?: number } | null>(null);
  let lineageInfo = $state<RunLineageInfo | null>(null);
  $effect(() => {
    // Wait until the run load settles and skip missing runs (avoids duplicate/404 lineage fetches).
    // Re-fetch when a live run transitions into a waiting state so fork points appear immediately.
    const status = $runStore.status;
    void waiting?.kind;
    if (status === "loading" || $runStore.notFound) return;
    void fetchRunLineage(runId).then((i) => (lineageInfo = i));
  });
  // A run a budget stopped says so in its header (`lib/budgets.ts`); read once the run has ended.
  let budgetStop = $state<ReturnType<typeof stoppedChip>>(undefined);
  $effect(() => {
    if (!isRunSettled($runStore.status) || $runStore.notFound) return;
    void fetchRunBudgetEvents(runId).then((evs) => (budgetStop = stoppedChip(evs)));
  });
  async function onRerunStarted(newRunId: string, what: "rerun" | "fork") {
    rerunDrawer = null;
    toast.success(what === "fork" ? "Fork started" : "Rerun started", "Opening the new run.");
    await goto(`/run/${newRunId}`);
  }

  let renaming = $state(false);
  async function rename(label: string) {
    renaming = false;
    const next = label.trim();
    if (!next || next === title) return;
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/label`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: next }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        toast.error("Rename failed", body.error ?? `Server returned ${res.status}`);
        return;
      }
      renamedTo = next;
      toast.success("Run renamed", next);
    } catch (e) {
      toast.error("Rename failed", String(e));
    }
  }

  let comparing = $state(false);
  let savingCase = $state(false);
  const evalCase = $derived(evalCaseAction({ settled: isRunSettled($runStore.status), events: $runStore.events, hasLaunch: $runStore.launchParams !== null }));

  const exportItems = $derived<readonly RunMenuItem[]>([
    { label: "Run and events (JSON)", icon: "download", onSelect: exportJSON },
    { label: "Raw trace (JSONL)", icon: "download", onSelect: downloadTrace },
    { label: "Copy raw trace", icon: "copy", onSelect: copyTrace },
    { label: "Copy answer as Markdown", icon: "copy", onSelect: copyMarkdown },
  ]);

  const moreItems = $derived<readonly RunMenuItem[]>([
    ...(isRunSettled($runStore.status) && replayMax > 0 ? [{ label: `Replay (${loopsLabel(replayMax)})`, icon: "replay" as const, onSelect: enterReplay }] : []),
    { label: "Compare with…", icon: "steps", onSelect: () => (comparing = true) },
    { label: "Rename", icon: "edit", onSelect: () => (renaming = true) },
    { label: "Copy run id", icon: "copy", onSelect: async () => { await navigator.clipboard.writeText(runId); toast.success("Run id copied", runId); } },
    { label: deletingRun ? "Deleting…" : "Delete run", icon: "trash", danger: true, disabled: deletingRun, onSelect: () => (showDeleteConfirm = true) },
  ]);

  onDestroy(() => {
    stopReplayPlay();
    runStore.destroy();
  });
</script>

<svelte:head>
  <title>{title} · Cortex</title>
</svelte:head>

<div class="run">
  {#if $runStore.notFound}
    <div class="not-found" data-testid="run-not-found">
      <h1 class="sr-only">Run not found</h1>
      <EmptyState
        icon="alert"
        title="Run not found"
        description="No run with ID {runId} exists in Cortex."
      >
        {#snippet actions()}
          <Button variant="primary" href="/runs">Back to Runs</Button>
        {/snippet}
      </EmptyState>
    </div>
  {:else}
  <RunHeader
    {runId}
    {title}
    status={$runStore.status}
    view={headerView}
    tolerated={$runStore.status === "completed" && $runStore.vitals.toleratedBy
      ? `The kernel ended partial and the runtime shipped success (${$runStore.vitals.toleratedBy})${$runStore.vitals.statusReason ? `: ${$runStore.vitals.statusReason}` : ""}`
      : undefined}
    {budgetStop}
    chatSessionId={$runStore.chatSessionId}
    chatSessionName={$runStore.chatSessionName}
    continuedFrom={$runStore.continuedFrom}
    canRerun={$runStore.launchParams !== null}
    onRerunAsIs={() => void doRerun()}
    onRerunWithChanges={() => (rerunDrawer = {})}
    lineage={lineageInfo?.lineage}
    lineageKids={lineageInfo?.children ?? []}
    busy={{ chat: openingChat, rerun: rerunning, delete: deletingRun }}
    {exportItems}
    {moreItems}
    {renaming}
    onRename={(label) => void rename(label)}
    onCancelRename={() => (renaming = false)}
    onContinueInChat={() => void continueInChat()}
    evalCase={evalCase}
    onSaveEvalCase={() => (savingCase = true)}
    onEditAndRerun={() => void goto(`/lab?fromRun=${encodeURIComponent(runId)}`)}
    onPause={() => void runStore.pause()}
    onResume={() => void runStore.resume()}
    onStop={() => void runStore.stop()}
    onTerminate={() => void confirmTerminate()}
    control={controlView}
    controlApplied={$controlApplied ? appliedNote($controlApplied) : undefined}
    approvals={approvals.length > 0
      ? approvals.map((a) => ({
          key: `${a.approvalRunId}|${a.gateId}`,
          toolName: a.toolName,
          detail: a.detail,
          ...(a.subAgent !== undefined ? { subAgent: a.subAgent } : {}),
          busy: deciding,
          onApprove: () => void decideApproval(a, "approve"),
          onDeny: () => void decideApproval(a, "deny"),
        }))
      : undefined}
    safety={safetySummary.tone
      ? { count: safetySummary.count, tone: safetyBadgeTone(safetySummary.tone), onOpen: openSafety }
      : undefined}
    judgments={judgmentBadge
      ? { text: judgmentBadge.text, tone: judgmentBadgeTone(judgmentBadge), onOpen: openJudgments }
      : undefined}
  />

  <RunVitals vitals={$runStore.vitals} status={$runStore.status} traceOnly={$runStore.traceOnly === true} {entropy} {replayLoop} {replayMax} {strategyLabel} />
  {#if replayLoop !== null}
    <RunReplayBar
      loop={replayLoop}
      max={replayMax}
      playing={replayPlaying}
      onBack={() => { if (replayLoop !== null && replayLoop > 1) replayLoop--; }}
      onForward={() => { if (replayLoop !== null && replayLoop < replayMax) replayLoop++; }}
      onPlay={startReplayPlay}
      onPause={stopReplayPlay}
      onExit={exitReplay}
    />
  {/if}
  <SkillActivationRow skills={runSkillsFromLive($runStore.events)} variant="strip" />

  <div class="body">
    <div class="left">
      {#if $runStore.status === "failed"}
        <RunEndingBanner {ending} cause={failureMessage} />
      {/if}
      <!-- Quiet, informational: a finish the strategy accepted, the to-do outcome, an answer from unread results. -->
      <RunNotes notes={runNotes} />
      <RunTask {task} settled={$runStore.events.length > 0} clipped={runTaskClippedOf($runStore.events)} />
      <RunFinalDeliverable
        status={$runStore.status}
        deliverableText={finalDeliverableText}
        streamText={$runStore.streamText}
        failureMessage=""
        abstained={ending?.ending === "abstained"}
        meta={finalMeta}
        structuredObject={$runStore.structuredObject}
        structuredError={$runStore.structuredError}
        structuredReport={$runStore.structuredReport}
        structuredSchema={$runStore.launchParams?.outputSchema}
        calls={deliverableCalls}
      />
      <AnswerFlag {runId} reloadKey={receiptReloadKey($runStore.status, panelEvents)} onOpenReceipt={() => (tab = "receipt")} />
      <RunCauseCard
        {runId}
        settled={isRunSettled($runStore.status)}
        defaultOpen={causeOpenByDefault($runStore.status, ending?.ending)}
        loops={traceLoops}
        onSelectLoop={focusLoop}
        {callLoops}
        onInspectLoop={(loop) => (traceInspect = { loop })}
      />
      <RunLiveToolCalls events={$runStore.events} live={!isRunSettled($runStore.status)} />
      <RunChildren {runId} />
      <!-- The Answer panel above shows the final answer, so the trace does not open it again. -->
      <TracePanel forkPoints={isRunSettled($runStore.status) || lineageInfo?.fork?.available ? lineageInfo?.fork : undefined} onFork={(n) => (rerunDrawer = { fork: n })} autoOpenFinal={false} frames={$traceStore} timeline={$timelineStore} status={$runStore.status} streamText={$runStore.streamText} frame={selectedFrame} focus={traceFocus} inspect={traceInspect} safetyMarks={safetySummary.byLoop} {contextWindow} />
    </div>
    <RunInspector
      bind:tab
      {runId}
      agentId={$runStore.agentId}
      status={$runStore.status}
      traceOnly={$runStore.traceOnly === true}
      vitals={$runStore.vitals}
      signal={$signalStore}
      {entropy}
      debrief={$runStore.debrief}
      launchParams={$runStore.launchParams}
      events={panelEvents}
      timeline={$timelineStore}
      {contextWindow}
      onInspectCall={(call) => (traceInspect = { loop: call.iteration, callId: call.id })}
      {messageCount}
      {strategyLabel}
      safety={safetyEntries}
      safetyCount={safetySummary.count}
      judgments={judgmentLedger}
      {traceLoops}
      onSelectLoop={focusLoop}
      onSelectIteration={(n) => {
        selectedIteration = n;
        signalStore.selectIteration(n);
      }}
    />
  </div>
  {/if}
</div>

{#if showDeleteConfirm}
  <ConfirmModal
    title="Delete run"
    message="Delete {title}? This permanently removes the run and all its events from Cortex."
    confirmLabel="Delete"
    onConfirm={confirmDeleteRun}
    onCancel={() => (showDeleteConfirm = false)}
  />
{/if}

<CompareWithPicker open={comparing} {runId} onclose={() => (comparing = false)} />
<SaveEvalCaseDrawer open={savingCase} source={{ runId }} onclose={() => (savingCase = false)} />
<RerunDrawer open={rerunDrawer !== null} {runId} launch={$runStore.launchParams} forkIteration={rerunDrawer?.fork} onclose={() => (rerunDrawer = null)} onStarted={(id, what) => void onRerunStarted(id, what)} />

<style>
  .run { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; background: var(--cortex-canvas); }
  .not-found { display: grid; place-items: center; flex: 1; min-height: 0; padding: 24px; }
  .body { display: grid; grid-template-columns: minmax(0, 1fr) 420px; flex: 1; min-height: 0; }
  .left { display: grid; grid-template-columns: minmax(0, 1fr); grid-auto-rows: max-content; gap: 20px; align-content: start; min-height: 0; overflow-y: auto; padding: 20px 24px 40px; --cortex-stick-inset: 20px; }
  .body > :global(.insp) { border-left: 1px solid var(--cortex-line); }
  /* Below 1360px the inspector stacks under the trace in one scroll. */
  @media (max-width: 1359px) {
    /* max-content rows: in a height-bounded grid, auto rows would shrink to fit and overlap. */
    .body { grid-template-columns: minmax(0, 1fr); grid-auto-rows: max-content; overflow-y: auto; align-content: start; }
    /* Stacked, `.body` scrolls and has no padding, so nothing offsets sticky children. */
    .left { overflow: visible; padding-bottom: 20px; --cortex-stick-inset: 0px; }
    .body > :global(.insp) { border-left: 0; border-top: 1px solid var(--cortex-line); }
    /* Stacked, the inspector spans the page: cap its content to a readable width so label and value stay together. */
    .body > :global(.insp .content) { overflow: visible; max-width: 720px; }
  }
</style>
