<script lang="ts">
  /**
   * Grouped Triggers panel for `/autonomics` (both overview tab and per-autonomic
   * detail view). Shows trigger kind icon, schedule/event badge, enabled toggle,
   * firing/suppressed counts, inline 0-token Test-Fire, Edit, Clone, Delete,
   * plus the recent firing history log.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import { formatInboxTimestamp } from "$lib/bot-inbox.js";
  import {
    buildEditReflexInChatPrompt,
    formatFiringDuration,
    formatLastVerdict,
    formatNextRunAt,
    formatReflexCost,
    formatReflexSpendSummary,
    pendingReflexChatDraft,
  } from "$lib/reflexes.js";
  import {
    formatTriggerSpec,
    triggerKindIcon,
    triggerKindLabel,
    triggerOutcomeLabel,
    triggerOutcomeTone,
    type PollTriggerResult,
    type RunTriggerResult,
    type SimulateTriggerResult,
    type TriggerFiringRecord,
    type TriggerRecord,
  } from "$lib/triggers.js";
  import { triggersStore } from "$lib/stores/triggers-store.js";
  import { webhookUnsignedChip } from "$lib/webhook-signing.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";

  interface Props {
    triggers: readonly TriggerRecord[];
    firings: readonly TriggerFiringRecord[];
    scopedAutonomicId?: string | null;
    busyById?: Readonly<Record<string, boolean>>;
    autonomicNames?: Readonly<Record<string, string>>;
    onnotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
    oneditinchat?: (autonomicId: string, prompt: string) => void;
  }

  let {
    triggers,
    firings,
    scopedAutonomicId = null,
    busyById = {},
    autonomicNames = {},
    onnotice,
    oneditinchat,
  }: Props = $props();

  let confirmingDeleteId = $state<string | null>(null);
  let testingId = $state<string | null>(null);
  let runningId = $state<string | null>(null);
  let copiedWebhookId = $state<string | null>(null);
  let quickSimById = $state<Record<string, SimulateTriggerResult>>({});
  let quickPollById = $state<Record<string, PollTriggerResult>>({});
  let quickRunById = $state<Record<string, RunTriggerResult>>({});

  const grouped = $derived.by(() => {
    const map = new Map<string, TriggerRecord[]>();
    for (const t of triggers) {
      const list = map.get(t.autonomicId) ?? [];
      list.push(t);
      map.set(t.autonomicId, list);
    }
    return [...map.entries()];
  });

  async function handleToggle(t: TriggerRecord, nextEnabled: boolean): Promise<void> {
    const res = await triggersStore.toggle(t.id, nextEnabled);
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    onnotice?.({ tone: "ok", text: nextEnabled ? `Enabled trigger "${t.name}".` : `Paused trigger "${t.name}".` });
  }

  async function handleRunNow(t: TriggerRecord): Promise<void> {
    runningId = t.id;
    const res = await triggersStore.runNow(t.id);
    runningId = null;
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    quickRunById = { ...quickRunById, [t.id]: res.data };
    void triggersStore.loadFirings({
      ...(scopedAutonomicId ? { autonomicId: scopedAutonomicId } : {}),
      limit: 40,
    });
    if (res.data.fired) {
      onnotice?.({
        tone: "ok",
        text: res.data.runId
          ? `Running "${t.name}" (${res.data.runId}).`
          : `Ran "${t.name}".`,
      });
    } else {
      onnotice?.({ tone: "bad", text: `"${t.name}" did not fire: ${res.data.reason}` });
    }
  }

  async function handleQuickTestFire(t: TriggerRecord): Promise<void> {
    testingId = t.id;
    if (t.kind === "mcp_poll") {
      const fireRes = await triggersStore.testFire(t.id);
      testingId = null;
      if (!fireRes.ok) {
        onnotice?.({ tone: "bad", text: fireRes.error });
        return;
      }
      quickPollById = { ...quickPollById, [t.id]: fireRes.data };
      return;
    }
    if (t.kind === "delta_poll") {
      const pollRes = await triggersStore.pollNow(t.id);
      testingId = null;
      if (!pollRes.ok) {
        onnotice?.({ tone: "bad", text: pollRes.error });
        return;
      }
      quickPollById = { ...quickPollById, [t.id]: pollRes.data };
      return;
    }
    const res = await triggersStore.simulate({
      triggerId: t.id,
      sampleEvent: {
        name: t.config.eventName ?? undefined,
        payload: {},
      },
    });
    testingId = null;
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    quickSimById = { ...quickSimById, [t.id]: res.data };
  }

  async function copyWebhookUrl(t: TriggerRecord): Promise<void> {
    const path = t.config.webhookPath || `/api/triggers/webhook/${t.id}`;
    try {
      await navigator.clipboard.writeText(path);
      copiedWebhookId = t.id;
      setTimeout(() => { if (copiedWebhookId === t.id) copiedWebhookId = null; }, 1600);
    } catch {
      /* clipboard may be unavailable in headless tests */
    }
  }

  function handleEditInChat(t: TriggerRecord): void {
    const prompt = buildEditReflexInChatPrompt({
      title: t.name,
      kind: t.kind,
      prompt: t.promptTemplate,
      spec: formatTriggerSpec(t),
      reflexId: t.id,
    });
    pendingReflexChatDraft.set({ autonomicId: t.autonomicId, prompt });
    if (oneditinchat) {
      oneditinchat(t.autonomicId, prompt);
    } else if (typeof window !== "undefined") {
      window.location.assign(`/autonomics?agentId=${encodeURIComponent(t.autonomicId)}`);
    }
  }

  async function handleDelete(t: TriggerRecord): Promise<void> {
    const res = await triggersStore.remove(t.id);
    confirmingDeleteId = null;
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    onnotice?.({ tone: "ok", text: `Deleted reflex "${t.name}".` });
  }
</script>

<div class="tp-wrap" data-testid="triggers-panel">
  <div class="tp-head">
    <div class="tp-head-left">
      <h2 class="tp-title">Reflexes</h2>
      <span class="tp-count">{triggers.length}</span>
    </div>
    <Button
      size="sm"
      variant="primary"
      icon="plus"
      onclick={() => triggersStore.openCreate(scopedAutonomicId ?? "")}
      data-testid="new-trigger-btn"
    >
      {scopedAutonomicId ? "Add reflex" : "New reflex"}
    </Button>
  </div>

  {#if triggers.length === 0}
    <EmptyState
      icon="bolt"
      title="No reflexes configured yet"
      description="Attach stimulus-driven reflexes (schedules, connector watches, webhooks, or events) and dry-run them with 0-token Test stimulus."
    >
      {#snippet actions()}
        <Button
          size="sm"
          variant="primary"
          icon="plus"
          onclick={() => triggersStore.openCreate(scopedAutonomicId ?? "")}
        >
          {scopedAutonomicId ? "Add reflex" : "New reflex"}
        </Button>
      {/snippet}
    </EmptyState>
  {:else}
    <div class="tp-groups">
      {#each grouped as [autonomicId, groupTriggers] (autonomicId)}
        <section class="tp-group" data-testid="trigger-group-{autonomicId}">
          {#if !scopedAutonomicId}
            <div class="tp-group-head cx-wrap">
              <a class="tp-group-link cx-wrap" href="/autonomics?agentId={encodeURIComponent(autonomicId)}">
                <Icon name="daemon" size="sm" />
                <span class="cx-wrap">{autonomicNames[autonomicId] || autonomicId}</span>
                <span class="tp-mono-dim cx-wrap">{autonomicId}</span>
              </a>
              <span class="tp-count">{groupTriggers.length}</span>
            </div>
          {/if}

          <ul class="tp-list">
            {#each groupTriggers as t (t.id)}
              {@const busy = Boolean(busyById[t.id])}
              {@const sim = quickSimById[t.id]}
              {@const poll = quickPollById[t.id]}
              {@const liveRun = quickRunById[t.id]}
              {@const verdict = formatLastVerdict(t.lastVerdict ?? t.lastOutcome)}
              <li class="tp-row" class:paused={!t.enabled} data-testid="trigger-row-{t.id}">
                <div class="tp-row-main">
                  <div class="tp-row-info">
                    <span class="tp-kind-ico" use:tooltip={triggerKindLabel(t.kind)}>
                      <Icon name={triggerKindIcon(t.kind)} size="sm" />
                    </span>
                    <div class="tp-row-text">
                      <div class="tp-row-top">
                        <span class="tp-name cx-wrap">{t.name}</span>
                        <span data-testid="trigger-transport-{t.id}">
                          <Badge tone={t.enabled ? "io" : "warn"}>
                            {triggerKindLabel(t.kind)}
                          </Badge>
                        </span>
                        <code class="tp-spec" use:tooltip={formatTriggerSpec(t)}>{formatTriggerSpec(t)}</code>
                        {#if t.kind === "webhook"}
                          <IconButton
                            icon={copiedWebhookId === t.id ? "check" : "copy"}
                            label="Copy webhook URL"
                            size="sm"
                            onclick={() => void copyWebhookUrl(t)}
                            data-testid="trigger-copy-webhook-{t.id}"
                          />
                        {/if}
                        {#if webhookUnsignedChip(t)}
                          {@const chip = webhookUnsignedChip(t)}
                          <span data-testid="trigger-unsigned-{t.id}" use:tooltip={chip?.hint ?? ""}>
                            <Badge tone="warn">{chip?.label}</Badge>
                          </span>
                        {/if}
                        {#if t.matchers.conditions.length > 0}
                          <Badge tone="io" data>
                            {t.matchers.conditions.length} {t.matchers.logic.toUpperCase()}
                          </Badge>
                        {/if}
                      </div>
                      <div class="tp-row-meta" data-testid="reflex-telemetry-{t.id}">
                        <span>Next: <strong class="tp-meta-val">{formatNextRunAt(t.nextRunAt, t.enabled, t.kind)}</strong></span>
                        <span class="tp-sep">·</span>
                        <Badge tone={verdict.tone}>{verdict.label}</Badge>
                        <span class="tp-sep">·</span>
                        <span>{t.suppressedCount} suppressed · 0 tok</span>
                        {#if formatReflexSpendSummary(t)}
                          <span class="tp-sep">·</span>
                          <span class="tp-mono-dim">{formatReflexSpendSummary(t)}</span>
                        {/if}
                        {#if t.lastFiredAt}
                          <span class="tp-sep">·</span>
                          <span>last {formatInboxTimestamp(t.lastFiredAt)}</span>
                        {/if}
                      </div>
                    </div>
                  </div>

                  <div class="tp-row-actions">
                    <Switch
                      id="trig-sw-{t.id}"
                      label={t.enabled ? "On" : "Off"}
                      checked={t.enabled}
                      disabled={busy}
                      onchange={(checked) => void handleToggle(t, checked)}
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      icon="bolt"
                      disabled={runningId === t.id || !t.enabled || busy}
                      onclick={() => void handleRunNow(t)}
                      data-testid="trigger-run-now-{t.id}"
                    >
                      {runningId === t.id ? "Running…" : "Run now"}
                    </Button>
                    <Button
                      size="sm"
                      variant="default"
                      icon={t.kind === "delta_poll" ? "retry" : "play"}
                      disabled={testingId === t.id}
                      onclick={() => void handleQuickTestFire(t)}
                      data-testid="trigger-testfire-{t.id}"
                    >
                      {testingId === t.id
                        ? t.kind === "delta_poll" ? "Polling…" : "Testing…"
                        : t.kind === "delta_poll" ? "Poll now (0 tok)" : "Test stimulus (0 tok)"}
                    </Button>
                    <IconButton icon="chat" label="Edit in chat" size="sm" onclick={() => void handleEditInChat(t)} />
                    <IconButton icon="edit" label="Edit reflex" size="sm" onclick={() => triggersStore.openEdit(t)} />
                    <IconButton icon="copy" label="Clone reflex" size="sm" onclick={() => triggersStore.openClone(t)} />
                    {#if confirmingDeleteId === t.id}
                      <Button size="sm" variant="danger" disabled={busy} onclick={() => void handleDelete(t)}>
                        Confirm
                      </Button>
                      <Button size="sm" variant="ghost" onclick={() => { confirmingDeleteId = null; }}>
                        Cancel
                      </Button>
                    {:else}
                      <IconButton
                        icon="trash"
                        label="Delete trigger"
                        size="sm"
                        onclick={() => { confirmingDeleteId = t.id; }}
                      />
                    {/if}
                  </div>
                </div>

                {#if liveRun}
                  <div
                    class="tp-sim-strip"
                    class:matched={liveRun.fired}
                    class:suppressed={!liveRun.fired}
                    data-testid="trigger-run-strip-{t.id}"
                  >
                    <Badge tone={triggerOutcomeTone(liveRun.outcome)}>
                      {liveRun.fired ? "Dispatched" : triggerOutcomeLabel(liveRun.outcome)}
                    </Badge>
                    <span class="tp-sim-reason">{liveRun.reason}</span>
                    {#if liveRun.runId}
                      <a class="tp-run-link" href="/run/{encodeURIComponent(liveRun.runId)}">{liveRun.runId}</a>
                    {/if}
                  </div>
                {:else if poll}
                  <div
                    class="tp-sim-strip"
                    class:matched={poll.ok && poll.matchedCount > 0}
                    class:suppressed={!poll.ok || poll.notModified}
                    data-testid="trigger-poll-strip-{t.id}"
                  >
                    <Badge tone={poll.ok ? (poll.notModified ? "neutral" : "ok") : "warn"}>
                      {poll.notModified ? "304 / Unchanged" : poll.ok ? `${poll.matchedCount} new` : `HTTP ${poll.status ?? 0}`}
                    </Badge>
                    <span class="tp-sim-reason">
                      {poll.error
                        ? poll.error
                        : poll.notModified
                          ? "No delta since last cursor — 0 firings."
                          : `Polled ${poll.matchedCount} new stimulus item(s)${poll.cursor ? ` · cursor ${poll.cursor}` : ""}.`}
                    </span>
                    <span class="tp-mono-dim">0 tokens</span>
                  </div>
                {:else if sim}
                  <div
                    class="tp-sim-strip"
                    class:matched={sim.matched}
                    class:suppressed={!sim.matched}
                    data-testid="trigger-sim-strip-{t.id}"
                  >
                    <Badge tone={triggerOutcomeTone(sim.outcome)}>{triggerOutcomeLabel(sim.outcome)}</Badge>
                    <span class="tp-sim-reason">{sim.reason}</span>
                    <span class="tp-mono-dim">0 tokens</span>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>
  {/if}

  <section class="tp-log" aria-label="Trigger firing log" data-testid="trigger-firing-log">
    <div class="tp-head-left">
      <h3 class="tp-sub-title">Recent firing log</h3>
      <span class="tp-count">{firings.length}</span>
    </div>
    {#if firings.length === 0}
      <p class="tp-empty-log">No trigger evaluations recorded yet.</p>
    {:else}
      <ul class="tp-log-list">
        {#each firings as f (f.id)}
          <li class="tp-log-row">
            <Badge tone={triggerOutcomeTone(f.outcome)}>{triggerOutcomeLabel(f.outcome)}</Badge>
            <span class="tp-log-name">{f.triggerName || f.triggerId}</span>
            {#if f.eventName}
              <code class="tp-log-event">{f.eventName}</code>
            {/if}
            <span class="tp-log-reason">{f.reason}</span>
            {#if f.runId}
              <a class="tp-run-link" href="/run/{encodeURIComponent(f.runId)}">{f.runId}</a>
            {/if}
            {#if f.runStatus}
              <span class="tp-mono-dim">{f.runStatus}</span>
            {/if}
            {#if formatFiringDuration(f.durationMs)}
              <span class="tp-mono-dim">{formatFiringDuration(f.durationMs)}</span>
            {/if}
            {#if typeof f.costUsd === "number" && Number.isFinite(f.costUsd)}
              <span class="tp-mono-dim">{formatReflexCost(f.costUsd)}</span>
            {/if}
            <span class="tp-log-time">{formatInboxTimestamp(f.createdAt)}</span>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</div>

<style>
  .tp-wrap { display: flex; flex-direction: column; gap: 16px; max-width: 980px; }
  .tp-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .tp-head-left { display: inline-flex; align-items: center; gap: 8px; }
  .tp-title { margin: 0; font-size: var(--cortex-t-md); font-weight: 600; color: var(--cortex-text); }
  .tp-sub-title { margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .tp-count {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3); padding: 1px 6px; border-radius: 999px;
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
  }
  .tp-groups { display: flex; flex-direction: column; gap: 14px; }
  .tp-group { display: flex; flex-direction: column; gap: 8px; }
  .tp-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  /* With `cx-wrap` on the head, link and names, a long unbroken autonomic name or id wraps inside the card, not past it. */
  .tp-group-link {
    display: inline-flex; flex: 1 1 auto; flex-wrap: wrap; align-items: center; gap: 2px 6px;
    font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); text-decoration: none;
  }
  .tp-group-link:hover { color: var(--cortex-accent); }
  .tp-list, .tp-log-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  .tp-row {
    display: flex; flex-direction: column; gap: 8px; padding: 11px 13px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
  }
  .tp-row.paused { opacity: 0.72; }
  .tp-row-main { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .tp-row-info { display: flex; align-items: flex-start; gap: 10px; min-width: 0; flex: 1 1 280px; }
  .tp-kind-ico {
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; flex: none; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); color: var(--cortex-text-2);
  }
  .tp-row-text { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; }
  .tp-row-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
  .tp-name { font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .tp-spec {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    padding: 1px 6px; border-radius: 4px; border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2); color: var(--cortex-text-2);
    max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .tp-row-meta {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
    font-size: var(--cortex-t-2xs); color: var(--cortex-text-3);
  }
  .tp-sep { color: var(--cortex-text-3); }
  .tp-mono-dim { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .tp-row-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .tp-sim-strip {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    padding: 7px 10px; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
    font-size: var(--cortex-t-xs);
  }
  .tp-sim-strip.matched { border-color: var(--cortex-ok); }
  .tp-sim-strip.suppressed { border-color: var(--cortex-warn); }
  .tp-sim-reason { flex: 1 1 200px; color: var(--cortex-text); }
  .tp-log {
    display: flex; flex-direction: column; gap: 8px; padding-top: 8px;
    border-top: 1px solid var(--cortex-line);
  }
  .tp-empty-log { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .tp-log-row {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    padding: 7px 10px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1); font-size: var(--cortex-t-2xs);
  }
  .tp-log-name { font-weight: 600; color: var(--cortex-text); }
  .tp-log-event {
    font-family: var(--cortex-font-data); padding: 1px 5px; border-radius: 4px;
    background: var(--cortex-surface-2); color: var(--cortex-text-2);
  }
  .tp-log-reason { flex: 1 1 180px; color: var(--cortex-text-2); }
  .tp-run-link { font-family: var(--cortex-font-data); color: var(--cortex-accent); text-decoration: none; }
  .tp-run-link:hover { text-decoration: underline; }
  .tp-log-time { font-family: var(--cortex-font-data); color: var(--cortex-text-3); margin-left: auto; }
</style>
