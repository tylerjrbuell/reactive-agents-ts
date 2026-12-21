<script lang="ts">
  /**
   * Scheduled `Tidy memory` card inside Bot Settings → Soul & Memory.
   * Backed by `GET/PUT /api/memory/:agentId/tidy-schedule` and
   * `POST /api/memory/:agentId/tidy` (zero-token Tier-0 `tidyMemory`).
   */
  import { untrack } from "svelte";
  import {
    fetchMemoryTidySchedule,
    runMemoryTidy,
    saveMemoryTidySchedule,
    type MemoryTidyReport,
    type MemoryTidySchedule,
    type TidyCadence,
  } from "$lib/memory-studio.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";

  interface Props {
    agentId: string;
    onrefreshMemory: () => void;
    onnotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let { agentId, onrefreshMemory, onnotice }: Props = $props();

  let enabled = $state(false);
  let cadence = $state<TidyCadence>("daily");
  let maxSemanticEntries = $state("500");
  let episodicRetentionDays = $state("30");
  let scrubPoison = $state(true);
  let saving = $state(false);
  let runningMode = $state<"preview" | "live" | null>(null);
  let report = $state<MemoryTidyReport | null>(null);
  let error = $state("");

  const CADENCE_OPTIONS: readonly { value: TidyCadence; label: string }[] = [
    { value: "daily", label: "Daily" },
    { value: "weekly", label: "Weekly" },
    { value: "manual", label: "Manual only" },
  ];

  function applySchedule(s: MemoryTidySchedule): void {
    enabled = s.enabled;
    cadence = s.cadence;
    maxSemanticEntries = String(s.maxSemanticEntries);
    episodicRetentionDays = String(s.episodicRetentionDays);
    scrubPoison = s.scrubPoison;
    if (s.lastReport && !report) report = s.lastReport;
  }

  $effect(() => {
    const id = agentId;
    const ctrl = new AbortController();
    untrack(() => {
      error = "";
      report = null;
      void fetchMemoryTidySchedule(id, fetch, ctrl.signal)
        .then((s) => {
          if (!ctrl.signal.aborted) applySchedule(s);
        })
        .catch(() => {
          /* defaults remain active */
        });
    });
    return () => ctrl.abort();
  });

  function currentPolicy() {
    const maxSem = Math.max(10, Math.min(10_000, Number(maxSemanticEntries) || 500));
    const retDays = Math.max(1, Math.min(3650, Number(episodicRetentionDays) || 30));
    return {
      maxSemanticEntries: maxSem,
      episodicRetentionDays: retDays,
      scrubPoison,
    };
  }

  async function saveSettings(): Promise<void> {
    saving = true;
    error = "";
    try {
      const saved = await saveMemoryTidySchedule(agentId, {
        enabled,
        cadence,
        ...currentPolicy(),
      });
      applySchedule(saved);
      onnotice?.({ tone: "ok", text: "Saved Tidy memory schedule." });
    } catch (e) {
      error = e instanceof Error ? e.message : "Could not save tidy schedule.";
      onnotice?.({ tone: "bad", text: error });
    } finally {
      saving = false;
    }
  }

  async function runTidy(dryRun: boolean): Promise<void> {
    runningMode = dryRun ? "preview" : "live";
    error = "";
    try {
      const res = await runMemoryTidy(agentId, {
        policy: currentPolicy(),
        dryRun,
      });
      report = res;
      if (!dryRun) {
        onnotice?.({
          tone: "ok",
          text: `Tidied memory: ${res.deduped} deduped, ${res.expiredEpisodic} expired, ${res.poisonPurged} poison purged, ${res.keptPinned} pinned kept.`,
        });
        onrefreshMemory();
      }
    } catch (e) {
      error = e instanceof Error ? e.message : "Tidy memory failed.";
      onnotice?.({ tone: "bad", text: error });
    } finally {
      runningMode = null;
    }
  }
</script>

<div class="tidy-card" data-testid="bot-memory-tidy-card">
  <div class="tidy-row-toggle">
    <label class="tidy-check">
      <input
        type="checkbox"
        bind:checked={enabled}
        data-testid="tidy-enabled-toggle"
      />
      <span>Enable scheduled zero-token tidy</span>
    </label>
    <Badge tone={enabled ? "ok" : "neutral"}>{enabled ? cadence : "Off"}</Badge>
  </div>

  <div class="tidy-grid">
    <Field id="tidy-cadence-{agentId}" label="Cadence">
      <Select
        id="tidy-cadence-{agentId}"
        value={cadence}
        options={CADENCE_OPTIONS}
        onchange={(v) => {
          if (v === "daily" || v === "weekly" || v === "manual") cadence = v;
        }}
      />
    </Field>

    <Field id="tidy-max-sem-{agentId}" label="Max semantic facts">
      <Input
        id="tidy-max-sem-{agentId}"
        type="number"
        bind:value={maxSemanticEntries}
        placeholder="500"
        data-testid="tidy-max-semantic"
      />
    </Field>

    <Field id="tidy-ep-days-{agentId}" label="Episodic retention (days)">
      <Input
        id="tidy-ep-days-{agentId}"
        type="number"
        bind:value={episodicRetentionDays}
        placeholder="30"
        data-testid="tidy-episodic-days"
      />
    </Field>
  </div>

  <label
    class="tidy-check"
    use:tooltip={"Retroactively purge unpinned self-capability claims and empty-arg tool-gate refusals"}
  >
    <input
      type="checkbox"
      bind:checked={scrubPoison}
      data-testid="tidy-scrub-poison-toggle"
    />
    <span>Retroactive poison scrub (unpinned only)</span>
  </label>

  <div class="tidy-actions">
    <Button
      size="sm"
      variant="ghost"
      icon="eye"
      disabled={runningMode !== null}
      onclick={() => void runTidy(true)}
      data-testid="tidy-preview-btn"
    >
      {runningMode === "preview" ? "Previewing…" : "Preview (0-token)"}
    </Button>
    <Button
      size="sm"
      variant="default"
      icon="bolt"
      disabled={runningMode !== null}
      onclick={() => void runTidy(false)}
      data-testid="tidy-now-btn"
    >
      {runningMode === "live" ? "Tidying…" : "Tidy now"}
    </Button>
    <Button
      size="sm"
      variant="primary"
      icon="check"
      disabled={saving}
      onclick={() => void saveSettings()}
      data-testid="tidy-save-btn"
    >
      {saving ? "Saving…" : "Save"}
    </Button>
  </div>

  {#if error}
    <p class="tidy-err" role="alert">{error}</p>
  {/if}

  {#if report}
    <div class="tidy-report" data-testid="tidy-report">
      <div class="tidy-report-head">
        <span class="tidy-report-title">
          <Icon name={report.dryRun ? "eye" : "check-circle"} size="sm" />
          <span>{report.dryRun ? "Preview (0-token, no changes)" : "Last tidy report"}</span>
        </span>
        <span class="tidy-mono">{report.durationMs}ms</span>
      </div>
      <dl class="tidy-metrics">
        <div>
          <dt>Deduped</dt>
          <dd data-testid="tidy-count-deduped">{report.deduped}</dd>
        </div>
        <div>
          <dt>Expired</dt>
          <dd data-testid="tidy-count-expired">{report.expiredEpisodic + report.prunedStaleSemantic}</dd>
        </div>
        <div>
          <dt>Poison purged</dt>
          <dd data-testid="tidy-count-poison">{report.poisonPurged}</dd>
        </div>
        <div>
          <dt>Kept pinned</dt>
          <dd data-testid="tidy-count-pinned">{report.keptPinned}</dd>
        </div>
      </dl>
    </div>
  {/if}
</div>

<style>
  .tidy-card { display: flex; flex-direction: column; gap: 10px; }
  .tidy-row-toggle {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .tidy-check {
    display: inline-flex; align-items: center; gap: 8px;
    font-size: var(--cortex-t-xs); color: var(--cortex-text); cursor: pointer;
  }
  .tidy-grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px;
  }
  .tidy-actions {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end;
  }
  .tidy-err { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
  .tidy-report {
    display: flex; flex-direction: column; gap: 8px;
    padding: 10px 12px; border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1);
  }
  .tidy-report-head {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .tidy-report-title {
    display: inline-flex; align-items: center; gap: 6px;
    font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text);
  }
  .tidy-mono {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3); font-variant-numeric: tabular-nums;
  }
  .tidy-metrics {
    margin: 0; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px;
  }
  .tidy-metrics div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .tidy-metrics dt { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .tidy-metrics dd {
    margin: 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs);
    font-weight: 600; color: var(--cortex-text); font-variant-numeric: tabular-nums;
  }
  @media (max-width: 480px) {
    .tidy-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
