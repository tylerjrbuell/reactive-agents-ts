<script lang="ts">
  import { getContext } from "svelte";
  import type { ChatToolCall, ChatTurn } from "$lib/stores/chat-store.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { turnSteps, turnSummary, turnTranscript } from "$lib/stores/chat-timeline.js";
  import ChatLiveApproval from "$lib/components/ChatLiveApproval.svelte";
  import { groupToolNames } from "$lib/tool-groups.js";
  import { deliverablesOf, statusOfSubAgent, toolBadgesOf, type TranscriptTools } from "@reactive-agents/ui-core";
  import ChatElapsed from "$lib/components/ChatElapsed.svelte";
  import ChatModelWait from "$lib/components/ChatModelWait.svelte";
  import ChatTurnTimeline from "$lib/components/ChatTurnTimeline.svelte";
  import SubAgentSessionSheet from "$lib/components/chat/SubAgentSessionSheet.svelte";
  import type { BotWorkerRecord } from "$lib/bot-workers.js";
  import { collapseSubAgentLineage, normalizeSubAgentName, subAgentCard, type ChatSubAgent } from "$lib/sub-agent-view.js";
  import { clock } from "$lib/stores/clock.js";
  import { pendingApprovals } from "$lib/stores/approval-watcher.js";
  import {
    spawnAgentPillsFromToolCalls,
    unrepresentedSpawnPills,
    type SpawnAgentPillView,
  } from "$lib/spawn-agent-pill.js";
  import { mergeLiveTurnApprovals } from "$lib/floating-running-pill.js";
  import ChatPlanCard from "$lib/components/ChatPlanCard.svelte";
  import StrategyCard from "$lib/components/strategy/StrategyCard.svelte";
  import { reactLoopOf, strategyStatusOf } from "@reactive-agents/ui-core";
  import { planCardModel } from "$lib/checklist-view.js";
  import { loopArgs } from "$lib/tool-result-display.js";
  import { loopCallsOf, nonZeroShellExitOf } from "$lib/shell-exit-display.js";
  import { runningToolLabel } from "$lib/tool-call-label.js";
  import ChatRunEndingNote from "$lib/components/ChatRunEndingNote.svelte";
  import RunNotes from "$lib/components/run/RunNotes.svelte";
  import ChatRunFailedNote from "$lib/components/ChatRunFailedNote.svelte";
  import { abstentionInAnswer, bareEnding } from "$lib/turn-ending.js";
  import type { RunStopKind } from "@reactive-agents/ui-core";
  import ChatStructuredOutput from "$lib/components/ChatStructuredOutput.svelte";
  import ChatLiveInteraction from "$lib/components/ChatLiveInteraction.svelte";
  import StructuredResult from "$lib/components/StructuredResult.svelte";
  import GuardedMarkdown from "$lib/components/GuardedMarkdown.svelte";
  import RichAnswer from "$lib/components/answer/RichAnswer.svelte";
  import ChatSteeringRows from "$lib/components/chat/ChatSteeringRows.svelte";
  import ChatCompactionIndicator from "$lib/components/chat/ChatCompactionIndicator.svelte";
  import { splitBodyAtCompaction } from "$lib/chat-compaction.js";
  import { shouldCollapseWorkAccordion, workStepSummary } from "$lib/work-step-accordion.js";
  import { displayLivePhaseOf, isModelLoadWait } from "$lib/live-phase.js";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Status from "$lib/components/kit/Status.svelte";

  interface Props {
    turn: ChatTurn;
    /** Hide the goal-checks card (the user hid the plan). */
    planHidden?: boolean;
    /** Copy button on the answer; off when the host's action row already copies the turn. */
    answerCopy?: boolean;
    /** Retry from the ending note of a turn that did not finish (the latest turn only). */
    onRetry?: () => void;
    /** Compact context then retry on high-context failures (>= 70%). */
    onCompactRetry?: () => void;
    /** Stop kind of the Continue card offered for this turn: it replaces a generic ending note for the same stop (one card per stop). */
    continueOffered?: RunStopKind;
  }
  const { turn, planHidden = false, answerCopy = true, onRetry, onCompactRetry, continueOffered }: Props = $props();

  // The turn read as the agent talking (ui-core `buildTurnTranscript`): prose between
  // iterations, tool work between prose collapsed to one row each, then the answer.
  // Thinking, step detail and failure reasons live inside the groups.
  const steps = $derived(turnSteps(turn));
  const segments = $derived(turnTranscript(turn, steps));
  const body = $derived(segments.filter((s) => s.kind === "prose" || s.kind === "tools"));
  const bodySplit = $derived(splitBodyAtCompaction(body, turn.compaction));
  const answer = $derived(segments.find((s) => s.kind === "answer"));
  // The turn's reasoning as one collapsible pill (same chip and chevron as a tool run): open and growing
  // while the turn streams, collapsed once it ends, a click pins the viewer's choice.
  const thinking = $derived(segments.find((s) => s.kind === "thinking"));
  let thinkPinned = $state<boolean | null>(null);
  const thinkOpen = $derived(thinkPinned ?? thinking?.live ?? false);
  // How the run ended when it did not simply answer (failed, partial, abstained, files only).
  const ending = $derived(segments.find((s) => s.kind === "ending"));
  const summary = $derived(turnSummary(turn, steps));
  const hasToolGroups = $derived(body.some((s) => s.kind === "tools"));
  const lastIsRunningGroup = $derived.by(() => {
    const last = body.at(-1);
    return last?.kind === "tools" && last.running;
  });

  // Groups start collapsed; a click pins the viewer's choice.
  let open = $state<Record<string, boolean>>({});
  const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);

  // Calm single-line work-step accordion (`Worked for 12s >` / `Working for 4s >`) folding
  // completed reasoning and tool work so conversation prose reads cleanly.
  // While streaming, derive elapsed time from `$clock - turn.ts` (the exact same clock
  // `ChatTurnActions` / `ChatElapsed` reads) so header and footer timers never disagree.
  let workPinned = $state<boolean | null>(null);
  const workToolGroups = $derived(body.filter((s): s is TranscriptTools<ChatToolCall> => s.kind === "tools"));
  const workSummary = $derived.by(() => {
    const subCount = turn.subAgents?.length ?? 0;
    const toolCallCount = (workToolGroups.reduce((acc, g) => acc + g.calls.length, 0) || (turn.toolsUsed?.length ?? 0)) + subCount;
    const failedCount = workToolGroups.reduce((acc, g) => acc + toolBadgesOf(g.steps).unfixed, 0);
    const totalDur = workToolGroups.reduce((acc, g) => acc + (g.durationMs ?? 0), 0);
    const liveElapsed =
      turn.streaming === true && turn.ts > 0 ? Math.max(0, $clock - turn.ts) : undefined;
    const durationMs =
      liveElapsed !== undefined
        ? liveElapsed
        : totalDur > 0
          ? totalDur
          : typeof turn.durationMs === "number" && turn.durationMs > 0
            ? turn.durationMs
            : undefined;
    return workStepSummary({
      streaming: turn.streaming === true,
      hasThinking: thinking !== undefined,
      toolCallCount,
      stepCount: steps.length + subCount,
      failedCount,
      durationMs,
    });
  });
  const workCollapsed = $derived(
    shouldCollapseWorkAccordion({ live: workSummary.live, pinnedOpen: workPinned }),
  );
  const workExpanded = $derived(!workCollapsed);

  interface BotSubAgentNavigator {
    readonly getBotId: () => string;
    readonly getWorkers: () => readonly BotWorkerRecord[];
    readonly openWorker: (workerId: string) => void;
  }
  const botNav = getContext<BotSubAgentNavigator | undefined>("botSubAgentNavigator");
  const allTurnSubAgents = $derived(collapseSubAgentLineage([...(turn.subAgents ?? [])]));
  const pendingSubAgentNames = $derived(
    new Set($pendingApprovals.map((a) => a.subAgent).filter((s): s is string => Boolean(s))),
  );
  const spawnPills = $derived(
    unrepresentedSpawnPills(
      spawnAgentPillsFromToolCalls(turn.toolCalls, allTurnSubAgents, pendingSubAgentNames),
      allTurnSubAgents,
    ),
  );
  const subAgentChips = $derived.by(() => {
    const list = allTurnSubAgents;
    if (list.length === 0) return [];
    const workers = botNav ? botNav.getWorkers() : [];
    const nowMs = $clock;
    return list.map((agent) => {
      const ids = new Set<string>(
        [agent.key, agent.runId, agent.continuedFrom, ...(agent.aliases ?? [])]
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim()),
      );
      const normName = normalizeSubAgentName(agent.name);
      const worker = botNav
        ? (workers.find(
            (w) =>
              (w.subAgentId !== null && w.subAgentId !== undefined && ids.has(w.subAgentId)) ||
              ids.has(w.id) ||
              ids.has(w.sessionId) ||
              (w.continuedFrom !== null && w.continuedFrom !== undefined && ids.has(w.continuedFrom)),
          ) ??
            (normName
              ? workers.find(
                  (w) =>
                    normalizeSubAgentName(w.name) === normName ||
                    normalizeSubAgentName(w.slug) === normName,
                )
              : undefined) ??
            null)
        : null;
      return {
        agent,
        card: subAgentCard(agent, nowMs, turn.checklist),
        worker,
      };
    });
  });
  let openSubAgentKey = $state<string | null>(null);
  let openSubAgentErrorDetail = $state<string | null>(null);
  const openedSubAgent = $derived(subAgentChips.find((c) => c.agent.key === openSubAgentKey));

  function openSubAgentChip(agent: ChatSubAgent, worker: BotWorkerRecord | null, errorDetail?: string): void {
    if (botNav && worker) {
      botNav.openWorker(worker.id);
      return;
    }
    openSubAgentKey = agent.key;
    openSubAgentErrorDetail = errorDetail ?? null;
  }

  function openSpawnPill(pill: SpawnAgentPillView): void {
    const chip =
      (pill.subAgentKey ? subAgentChips.find((c) => c.agent.key === pill.subAgentKey) : undefined) ??
      (pill.childId ? subAgentChips.find((c) => c.agent.key === pill.childId) : undefined) ??
      subAgentChips.find((c) => c.agent.key === pill.id) ??
      subAgentChips.find((c) => c.agent.name === pill.name);
    if (chip) openSubAgentChip(chip.agent, chip.worker, pill.errorDetail);
  }

  function openSubAgentByName(name: string): void {
    const chip = subAgentChips.find((c) => c.agent.name === name);
    if (chip) openSubAgentChip(chip.agent, chip.worker);
  }

  /** Where the agent is when no tool runs and no text streams yet. */
  const stepLine = $derived(
    turn.streamProgress && turn.streamProgress.maxIterations > 0
      ? `step ${turn.streamProgress.iteration} of ${turn.streamProgress.maxIterations}`
      : undefined,
  );
  // The strategy's current phase ("Critiquing 1", "Exploring options, level 2") names what the idle
  // line is doing; otherwise fall back to the truthful live runtime phase ("Thinking", etc.).
  const phaseLine = $derived(turn.strategyRun ? strategyStatusOf(turn.strategyRun) : undefined);
  const livePhase = $derived(displayLivePhaseOf(turn.livePhase, phaseLine, isModelLoadWait(turn)));
  // The goal-checks card already draws a plan strategy's plan: the strategy card adds nothing then.
  const hasPlan = $derived(turn.checklist !== undefined && planCardModel(turn.checklist, { ended: !turn.streaming }).plan.length > 0);
  // The ReAct loop the reactive card draws: thought, action, observation per iteration (args redacted by previewArgs).
  const reactLoop = $derived(reactLoopOf({ steps: turn.reasoningSteps ?? [], calls: loopCallsOf(turn.toolCalls ?? []), ended: !turn.streaming, describeArgs: loopArgs }));
  // A run waiting on the user's approval is not thinking: the approval card says what it waits for.
  const waitingOnYou = $derived(turn.streaming === true && (turn.liveApproval !== undefined || turn.liveInteraction !== undefined));
  const showIdle = $derived(turn.streaming === true && answer === undefined && !lastIsRunningGroup && !waitingOnYou);
</script>

{#snippet toolGroup(g: TranscriptTools<ChatToolCall>)}
  {@const isOpen = open[g.key] ?? false}
  {@const b = toolBadgesOf(g.steps)}
  {@const shellWarn = !g.running && b.unfixed === 0 ? nonZeroShellExitOf(g.calls) : null}
  <!-- What the running call was called with, before it completes (never raw JSON). -->
  {@const runningCall = g.running ? g.calls.findLast((c) => c.status === "running") : undefined}
  {@const runningArgs = runningCall ? runningToolLabel(runningCall.name, runningCall.args) : ""}
  <div class="tool-group" data-testid="tool-group">
    <!-- One quiet row (spec section 8); expands into the step rows. -->
    <button
      type="button"
      class="toolrow"
      onclick={() => (open = { ...open, [g.key]: !isOpen })}
      aria-expanded={isOpen}
      aria-label="{g.running ? 'Running tools' : `${g.calls.length} tool call${g.calls.length === 1 ? '' : 's'}`}{b.unfixed > 0 ? `, ${b.unfixed} failed` : shellWarn ? `, ${shellWarn.badgeLabel}` : ''}. {isOpen ? 'Hide' : 'Show'} steps"
    >
      {#if g.running}
        <Status tone="running" label="Running" dotOnly />
      {:else if b.unfixed > 0}
        <span class="bad"><Icon name="alert" size="sm" /></span>
      {:else if shellWarn}
        <span class="warn"><Icon name="alert" size="sm" /></span>
      {:else}
        <Icon name="tool" size="sm" />
      {/if}
      <span class="lead">{g.running ? "Running" : `Ran ${g.calls.length}`}</span>
      <!-- One badge per tool (ui-core toolBadgesOf): failures colour their tool, fixed ones read fixed. -->
      {#each b.badges as badge (badge.name)}
        <span class="t" data-tone={badge.tone} use:tooltip={badge.label} data-testid="tool-badge">
          {#if badge.tone === "failed"}<Icon name="x" size="sm" />{:else if badge.tone === "fixed"}<Icon name="check" size="sm" />{/if}{badge.name}{#if badge.count > 1}&nbsp;×{badge.count}{/if}
        </span>
      {/each}
      {#if shellWarn}<span class="t" data-tone="warn" data-testid="shell-exit-badge">{shellWarn.badgeLabel}</span>{/if}
      {#if b.overflow > 0}<span class="t" use:tooltip={b.overflowNames.join(", ")}>+{b.overflow}</span>{/if}
      {#if runningArgs !== ""}<span class="args" data-testid="running-tool-args">{runningArgs}</span>{/if}
      {#if b.unfixed > 0}<span class="bad">{b.unfixed} failed</span>{/if}
      {#if !g.running && g.durationMs !== undefined}<span class="dur">{fmtMs(g.durationMs)}</span>{/if}
      <span class="chev" class:open={isOpen}><Icon name="chevron" size="sm" /></span>
    </button>
    {#if isOpen}
      <div class="tool-steps">
        <ChatTurnTimeline {turn} only={g.steps} />
      </div>
    {/if}
  </div>
{/snippet}

<div class="transcript" data-testid="chat-transcript">
  {#if workSummary.visible}
    <div class="work-accordion" data-testid="work-step-accordion">
      <button
        type="button"
        class="work-toggle"
        data-testid="work-step-toggle"
        aria-expanded={workExpanded}
        onclick={() => (workPinned = !workExpanded)}
      >
        {#if workSummary.live}
          <Status tone="running" label="Working" dotOnly />
        {:else if workSummary.failedCount > 0}
          <span class="bad"><Icon name="alert" size="sm" /></span>
        {/if}
        <span class="work-label">{workSummary.label}</span>
        {#if workSummary.detail && workSummary.label.includes(" for ")}
          <span class="work-meta">{workSummary.detail}</span>
        {/if}
        {#if workSummary.failedCount > 0}
          <span class="bad">{workSummary.failedCount} failed</span>
        {/if}
        <span class="chev" class:open={workExpanded}><Icon name="chevron" size="sm" /></span>
      </button>

      {#if workExpanded}
        <div class="work-body" data-testid="work-step-body">
          {#if thinking}
            <div class="tool-group" data-testid="thinking-group">
              <button type="button" class="toolrow" onclick={() => (thinkPinned = !thinkOpen)} aria-expanded={thinkOpen} aria-label="Thinking. {thinkOpen ? 'Hide' : 'Show'} it">
                {#if thinking.live}<Status tone="running" label="Thinking" dotOnly />{:else}<Icon name="think" size="sm" />{/if}
                <span class="lead">Thinking</span>
                <span class="chev" class:open={thinkOpen}><Icon name="chevron" size="sm" /></span>
              </button>
              {#if thinkOpen}
                <!-- Auto-open while live: a bounded window on the newest lines; pinned open shows it all. -->
                <div class="tool-steps"><div class="think-clip" class:tail={thinking.live && thinkPinned !== true}><p class="think-text" data-testid="thinking-text">{thinking.text}</p></div></div>
              {/if}
            </div>
          {/if}
          {#each bodySplit.before as seg (seg.key)}
            {#if seg.kind === "tools"}
              {@render toolGroup(seg)}
            {/if}
          {/each}
          {#each bodySplit.after as seg (seg.key)}
            {#if seg.kind === "tools"}
              {@render toolGroup(seg)}
            {/if}
          {/each}
          {#if !hasToolGroups && !turn.streaming && turn.toolsUsed && turn.toolsUsed.length > 0}
            <!-- History loaded from the server keeps only tool names, not per-call detail. -->
            <div class="names">
              {#each groupToolNames(turn.toolsUsed) as tool (tool.name)}
                <span class="t">{tool.name}{tool.count > 1 ? ` ×${tool.count}` : ""}</span>
              {/each}
            </div>
          {/if}
          {#if subAgentChips.length > 0}
            <div class="subagent-chips" data-testid="work-subagent-chips">
              {#each subAgentChips as { agent, card, worker } (agent.key)}
                {@const st = statusOfSubAgent(card.state)}
                <button
                  type="button"
                  class="subagent-chip"
                  data-testid="work-subagent-chip-{agent.key}"
                  data-worker-id={worker?.id ?? ""}
                  use:tooltip={worker ? `Open worker chat: ${card.title}` : `Inspect sub-agent: ${card.title}`}
                  onclick={() => openSubAgentChip(agent, worker)}
                >
                  <Status tone={st.tone} label={st.label} dotOnly />
                  <span class="subagent-chip-name">{card.title}</span>
                  <Icon name="chevron" size="sm" />
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  {#each bodySplit.before as seg (seg.key)}
    {#if seg.kind === "prose"}
      <div class="prose" data-testid="transcript-prose"><GuardedMarkdown markdown={seg.text} showCopy={false} /></div>
    {/if}
  {/each}

  {#if turn.compaction && turn.compaction.phase !== "idle" && bodySplit.after.length > 0}
    <ChatCompactionIndicator state={turn.compaction} />
  {/if}

  {#each bodySplit.after as seg (seg.key)}
    {#if seg.kind === "prose"}
      <div class="prose" data-testid="transcript-prose"><GuardedMarkdown markdown={seg.text} showCopy={false} /></div>
    {/if}
  {/each}

  {#if spawnPills.length > 0}
    <div class="spawn-pills" data-testid="spawn-agent-pills">
      {#each spawnPills as pill (pill.id)}
        <button
          type="button"
          class="spawn-pill"
          data-testid="spawn-agent-pill-{pill.id}"
          data-status={pill.status}
          use:tooltip={pill.errorDetail ? `${pill.name} · ${pill.summary} — click for error details` : `${pill.name} · ${pill.summary}`}
          onclick={() => openSpawnPill(pill)}
        >
          <Status
            tone={pill.status === "waiting" ? "attention" : pill.status === "running" ? "running" : pill.status === "failed" ? "failed" : "done"}
            label={pill.summary}
            dotOnly
          />
          <span class="spawn-pill-name">{pill.name}</span>
          <span class="spawn-pill-sep" aria-hidden="true">·</span>
          <span class="spawn-pill-meta">{pill.summary}</span>
          {#if pill.tokens}
            <span class="spawn-pill-tok">{pill.tokens >= 1000 ? `${(pill.tokens / 1000).toFixed(1)}k tok` : `${pill.tokens} tok`}</span>
          {/if}
          <span class="spawn-pill-chev" aria-hidden="true"><Icon name="chevron" size="sm" /></span>
        </button>
      {/each}
    </div>
  {/if}

  {#if openedSubAgent}
    <SubAgentSessionSheet
      target={{ kind: "subagent", agent: openedSubAgent.agent }}
      errorDetail={openSubAgentErrorDetail ?? undefined}
      pendingApprovals={mergeLiveTurnApprovals($pendingApprovals, [turn.liveApproval]).filter((a) => a.subAgent === openedSubAgent.agent.name)}
      onClose={() => {
        openSubAgentKey = null;
        openSubAgentErrorDetail = null;
      }}
    />
  {/if}

  <!-- One question at a time: the run waits on one thing, and the amber card says which. -->
  {#if waitingOnYou && turn.liveApproval}
    <ChatLiveApproval
      approval={turn.liveApproval}
      onInspectSubAgent={(name) => openSubAgentByName(name)}
    />
  {:else if waitingOnYou && turn.liveInteraction}
    <ChatLiveInteraction question={turn.liveInteraction} />
  {/if}

  {#if turn.strategyRun}<StrategyCard run={turn.strategyRun} {hasPlan} loop={reactLoop} count={{ iterations: turn.iterations, maxIterations: turn.maxIterations }} />{/if}

  {#if turn.compaction && turn.compaction.phase !== "idle" && bodySplit.after.length === 0}
    <ChatCompactionIndicator state={turn.compaction} />
  {/if}

  {#if showIdle && turn.awaitingModelSince !== undefined && (!turn.livePhase || turn.livePhase.kind === "thinking")}
    <ChatModelWait since={turn.ts} label={livePhase.label} provider={turn.provider} {stepLine} />
  {:else if showIdle}
    <p
      class="thinking live-phase"
      data-testid="turn-thinking"
      data-live-phase={livePhase.kind}
      data-tone={livePhase.tone}
      use:tooltip={livePhase.label}
    >
      <span class="phase-ic" aria-hidden="true">
        {#if livePhase.tone === "bad"}
          <Icon name="x" size="sm" />
        {:else if livePhase.tone === "warn"}
          <Icon name="alert" size="sm" />
        {:else}
          <Status tone="running" label={livePhase.label} dotOnly />
        {/if}
      </span>
      <span class="phase-label">{livePhase.label}</span>
      {#if stepLine}<span class="wait">{stepLine}</span>{/if}
      {#if turn.ts > 0}<span class="wait"><ChatElapsed since={turn.ts} bare /></span>{/if}
      <span class="chat-dots" aria-hidden="true"><i></i><i></i><i></i></span>
    </p>
  {/if}

  {#if answer !== undefined}
    {#if answer.final === false}
      <!-- Text in flight may still turn out to be narration before a tool call: muted, unrendered. -->
      <p class="prose draft live-text">{answer.text}<span class="caret"></span></p>
    {:else if turn.streaming}
      <p class="prose live-text">{answer.text}<span class="caret"></span></p>
    {:else}
      <div class="prose" data-testid="transcript-answer">
        <RichAnswer markdown={answer.text} calls={turn.toolCalls ?? []} declared={turn.deliverables ?? []} structured={turn.structured?.object} hostCopies={!answerCopy} inlineCopy={answerCopy} />
      </div>
    {/if}
  {:else if !turn.streaming && deliverablesOf({ toolCalls: turn.toolCalls ?? [] }).length > 0}
    <!-- A run that wrote files and said nothing: its deliverables are the answer. -->
    <div class="prose" data-testid="transcript-deliverables">
      <RichAnswer markdown="" calls={turn.toolCalls ?? []} declared={turn.deliverables ?? []} structured={turn.structured?.object} />
    </div>
  {/if}
  {#if ending && !turn.streaming}
    <ChatRunEndingNote outcome={ending.outcome} reasonInAnswer={abstentionInAnswer(answer?.text, ending.outcome)} {onRetry} {onCompactRetry} {continueOffered} />
  {:else if bareEnding(turn)}
    <!-- Ended with no recorded outcome (older rows): still a cause line and Retry, never a bare tick. -->
    <ChatRunFailedNote error={undefined} {onRetry} {onCompactRetry} />
  {/if}
  <ChatSteeringRows rows={turn.steering} />
  {#if !turn.streaming}<RunNotes notes={turn.runNotes} />{/if}
  {#if turn.structured && !turn.streaming}
    <StructuredResult object={turn.structured.object} error={turn.structured.error} report={turn.structured.report} />
  {:else}
    <ChatStructuredOutput value={turn.liveObject} />
  {/if}

  <!-- Quiet footer: goal checks (open while a plan runs or a check fails), then the turn's rollup. -->
  {#if (turn.checklist && !planHidden) || (steps.length > 0 && !turn.streaming && summary.line !== "")}
    <div class="turn-foot">
      {#if turn.checklist && !planHidden}<ChatPlanCard checklist={turn.checklist} exitGate={turn.exitGate} turnComplete={!turn.streaming && !turn.awaitingApproval && !turn.liveApproval && !turn.liveInteraction} />{/if}
      {#if steps.length > 0 && !turn.streaming && summary.line !== ""}<p data-testid="turn-summary" class="summary">{summary.line}</p>{/if}
    </div>
  {/if}
</div>

<style>
  .transcript { display: grid; gap: 12px; min-width: 0; }
  /* Answers and narration: 15px Geist. Text lines stop at the prose measure; code
     blocks, tables and other blocks use the full chat column. */
  .prose {
    margin: 0;
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-md);
    line-height: var(--cortex-lh-read);
    color: var(--cortex-text);
    min-width: 0;
  }
  p.prose,
  .prose :global(:is(p, ul, ol, blockquote, h1, h2, h3, h4, h5, h6, dl)) { max-width: var(--cortex-prose-measure); }
  .live-text { white-space: pre-wrap; overflow-wrap: anywhere; }
  .draft { color: var(--cortex-text-2); }
  .caret {
    display: inline-block;
    width: 7px;
    height: 1em;
    margin-left: 2px;
    vertical-align: -0.15em;
    border-radius: 2px;
    background: var(--cortex-accent);
    animation: caret-blink 1s steps(2, start) infinite;
  }
  @keyframes caret-blink { to { visibility: hidden; } }
  :global(html[data-motion="reduce"]) .caret { animation: none; }

  .work-accordion { display: grid; gap: 6px; min-width: 0; }
  .work-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    width: fit-content;
    max-width: 100%;
    padding: 2px 4px 2px 0;
    border: 0;
    border-radius: var(--cortex-r-chip);
    background: transparent;
    color: var(--cortex-text-3);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-variant-numeric: tabular-nums;
    text-align: left;
    cursor: pointer;
    transition: color var(--cortex-d-fast) ease;
  }
  .work-toggle:hover { color: var(--cortex-text); }
  .work-toggle:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; }
  .work-label { font-weight: 500; }
  .work-meta { color: var(--cortex-text-3); font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); }
  .work-body {
    display: grid;
    gap: 6px;
    padding-left: 10px;
    border-left: 1px solid var(--cortex-line);
    min-width: 0;
  }

  .tool-group { display: grid; gap: 8px; min-width: 0; }
  .toolrow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    width: fit-content;
    max-width: 100%;
    padding: 5px 10px 5px 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font: inherit;
    font-size: var(--cortex-t-xs);
    text-align: left;
    cursor: pointer;
  }
  .toolrow:hover { border-color: var(--cortex-line-strong); color: var(--cortex-text); }
  .lead { font-weight: 600; color: var(--cortex-text); }
  .t {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    max-width: 14rem;
    padding: 1px 6px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    color: var(--cortex-io);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .t[data-tone="failed"] { color: var(--cortex-bad); background: var(--cortex-bad-tint); }
  .t[data-tone="warn"] { color: var(--cortex-warn); background: var(--cortex-warn-tint); }
  .t[data-tone="fixed"] { color: var(--cortex-ok); background: var(--cortex-ok-tint); }
  .t[data-tone="running"] { color: var(--cortex-accent); background: var(--cortex-accent-tint); }
  .bad { display: inline-flex; color: var(--cortex-bad); }
  .warn { display: inline-flex; color: var(--cortex-warn); }
  .dur { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .args {
    max-width: 28rem;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .chev { display: inline-flex; color: var(--cortex-text-3); transition: transform var(--cortex-d-fast); }
  .chev.open { transform: rotate(90deg); }
  .tool-steps { padding-left: 12px; border-left: 1px solid var(--cortex-line); }
  /* column-reverse anchors the newest lines at the bottom; older ones clip off the top. */
  .think-clip.tail { display: flex; flex-direction: column-reverse; max-height: 9em; overflow: hidden; }
  /* Reasoning streams in muted colour, never in the answer's. */
  .think-text { margin: 4px 0; font-size: var(--cortex-t-sm); line-height: var(--cortex-lh-read); color: var(--cortex-text-3); white-space: pre-wrap; overflow-wrap: anywhere; max-width: var(--cortex-prose-measure); }
  .names { display: flex; flex-wrap: wrap; gap: 4px; }
  .subagent-chips { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 2px; }
  .subagent-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border: 1px solid var(--cortex-line);
    border-radius: 999px;
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    cursor: pointer;
    transition: border-color var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .subagent-chip:hover { border-color: var(--cortex-line-strong); color: var(--cortex-text); }
  .subagent-chip-name { max-width: 14rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  .spawn-pills { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; max-width: 100%; }
  .spawn-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: min(100%, 26rem);
    max-height: 36px;
    padding: 4px 10px;
    border: 1px solid var(--cortex-line);
    border-radius: 999px;
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    line-height: 1.3;
    white-space: nowrap;
    overflow: hidden;
    cursor: pointer;
    transition: border-color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease;
  }
  .spawn-pill:hover { border-color: var(--cortex-accent); background: var(--cortex-surface-2); }
  .spawn-pill:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; }
  .spawn-pill[data-status="waiting"] { border-color: color-mix(in srgb, var(--cortex-warn) 55%, var(--cortex-line)); }
  .spawn-pill[data-status="failed"] { border-color: color-mix(in srgb, var(--cortex-bad) 55%, var(--cortex-line)); }
  .spawn-pill-name {
    font-weight: 600;
    flex: 0 1 auto;
    min-width: 0;
    max-width: 12rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .spawn-pill-sep { flex: 0 0 auto; color: var(--cortex-text-3); }
  .spawn-pill-meta {
    color: var(--cortex-text-2);
    flex: 0 1 auto;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .spawn-pill[data-status="failed"] .spawn-pill-meta { color: var(--cortex-bad); }
  .spawn-pill-tok {
    flex: 0 0 auto;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .spawn-pill-chev { display: inline-flex; flex: 0 0 auto; color: var(--cortex-text-3); }

  .thinking {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    min-width: 0;
    max-width: 100%;
    padding: 4px 10px;
    width: fit-content;
    border: 1px solid var(--cortex-line);
    border-radius: 999px;
    background: var(--cortex-surface-1);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    white-space: nowrap;
    overflow: hidden;
  }
  .thinking[data-tone="warn"] {
    border-color: color-mix(in srgb, var(--cortex-warn) 40%, var(--cortex-line));
    background: var(--cortex-warn-tint);
    color: var(--cortex-warn);
  }
  .thinking[data-tone="bad"] {
    border-color: color-mix(in srgb, var(--cortex-bad) 45%, var(--cortex-line));
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
  }
  .phase-ic { display: inline-flex; flex: 0 0 auto; align-items: center; }
  .phase-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 500;
  }
  .wait { flex: 0 0 auto; font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .chat-dots { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 2px; }

  .turn-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
  .summary {
    margin: 0;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
</style>
