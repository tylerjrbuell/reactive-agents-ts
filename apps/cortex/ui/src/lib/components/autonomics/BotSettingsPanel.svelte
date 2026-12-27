<script lang="ts">
  /**
   * Orca-caliber grouped Bot Settings suite for a selected Autonomic on `/autonomics`.
   *
   * Organized into six scannable grouped cards backed exclusively by existing
   * shared Cortex services (zero parallel logic or stub data):
   * - Agent (model & provider, max iterations, active/paused toggle)
   * - Permissions (ToolPosturePicker, approval policy, budget/spend caps)
   * - Triggers & Schedule (embeds Item 159 TriggersPanel)
   * - Soul & Memory (`BotSoulMemoryCard`: Soul editor + `BotMemoryDrawer`)
   * - Access (`BotAccessCard`: Connectors/MCP, Tools summary, Skills)
   * - Notifications (per-bot mute toggle persisted in config.notifications)
   */
  import { untrack } from "svelte";
  import {
    policySummaryToPosture,
    postureLabel,
    postureToAutonomy,
    type AutonomicEntry,
    type AutonomicPosture,
  } from "$lib/autonomics.js";
  import {
    DEFAULT_AUTONOMIC_MAX_ITERATIONS,
    fetchBotBudgets,
    fetchBotMcpServers,
    formatAgentModelSummary,
    formatApprovalSummary,
    formatBudgetSummary,
    formatNotificationsSummary,
    validateMaxIterationsInput,
    type BotBudgetSummary,
    type BotMcpServerSummary,
  } from "$lib/bot-settings.js";
  import { fetchAgentSkills, type AgentSkillsListing } from "$lib/agent-skills.js";
  import { fetchModelsForProvider, modelSelectOption } from "$lib/framework-models.js";
  import { fetchMemory, type MemoryListing } from "$lib/memory-studio.js";
  import { PROVIDER_FALLBACK, loadProviders } from "$lib/providers.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import type { TriggerFiringRecord, TriggerRecord } from "$lib/triggers.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import EffectivePolicyStrip from "$lib/components/policy/EffectivePolicyStrip.svelte";
  import PostureControl from "$lib/components/policy/PostureControl.svelte";
  import { resolveEffectivePolicyView } from "$lib/effective-policy.js";
  import TriggersPanel from "$lib/components/autonomics/TriggersPanel.svelte";
  import BotSoulMemoryCard from "$lib/components/autonomics/BotSoulMemoryCard.svelte";
  import BotAccessCard from "$lib/components/autonomics/BotAccessCard.svelte";
  import BotStrategyTierRow from "$lib/components/autonomics/BotStrategyTierRow.svelte";
  import BotEgressPolicyRow from "$lib/components/autonomics/BotEgressPolicyRow.svelte";
  import BotAuditLogRow from "$lib/components/autonomics/BotAuditLogRow.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";

  interface Props {
    entry: AutonomicEntry;
    triggers: readonly TriggerRecord[];
    firings: readonly TriggerFiringRecord[];
    busy?: boolean;
    triggersBusyById?: Readonly<Record<string, boolean>>;
    autonomicNames?: Readonly<Record<string, string>>;
    /** Omit the embedded Triggers & Schedule section when Triggers has its own dedicated tab. */
    hideTriggers?: boolean;
    onnotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let {
    entry,
    triggers,
    firings,
    busy = false,
    triggersBusyById = {},
    autonomicNames = {},
    hideTriggers = false,
    onnotice,
  }: Props = $props();

  type ExpandedSection = "model" | "iterations" | "budget" | "triggers";
  let expanded = $state<Partial<Record<ExpandedSection, boolean>>>({ triggers: true });

  // Live data from shared Cortex APIs
  let memoryListing = $state<MemoryListing | null>(null);
  let memoryLoading = $state(false);
  let memoryError = $state("");
  let skillsListing = $state<AgentSkillsListing | null>(null);
  let mcpServers = $state<readonly BotMcpServerSummary[]>([]);
  let budgets = $state<readonly BotBudgetSummary[]>([]);

  // Inline editor drafts
  let draftProvider = $state("anthropic");
  let draftModel = $state("");
  let providers = $state<Array<{ value: string; label: string }>>(
    PROVIDER_FALLBACK.map((p) => ({ value: p.id, label: p.label })),
  );
  let modelOptions = $state<Array<{ value: string; label: string; group?: string }>>([]);
  let loadingModels = $state(false);
  let modelNote = $state("");
  let modelReqSeq = 0;

  let draftMaxIter = $state(String(DEFAULT_AUTONOMIC_MAX_ITERATIONS));
  let maxIterError = $state("");

  let draftCostLimit = $state("");
  let draftTokenLimit = $state("");
  let budgetError = $state("");
  let savingKey = $state<string | null>(null);

  const currentPosture = $derived<AutonomicPosture>(
    entry.toolPosture ?? policySummaryToPosture(entry.policySummary),
  );
  const currentMaxIter = $derived(entry.maxIterations ?? DEFAULT_AUTONOMIC_MAX_ITERATIONS);
  const isActive = $derived(entry.status !== "paused");
  const isMuted = $derived(entry.notifications?.muted === true);
  const askRisky = $derived(entry.askBeforeRiskyTools !== false);
  const dynamicSubAgentsEnabled = $derived(entry.dynamicSubAgents === true || (entry.dynamicSubAgents === undefined && entry.role === "orchestrator"));

  const modelSummary = $derived(formatAgentModelSummary(entry));
  const approvalSummary = $derived(formatApprovalSummary(entry));
  const budgetSummary = $derived(formatBudgetSummary(entry, budgets));
  const notifSummary = $derived(formatNotificationsSummary(entry.notifications));
  const explicitCount = $derived(
    (entry.policySummary?.allowedTools.length ?? 0) +
      (entry.policySummary?.requireApprovalTools.length ?? 0),
  );
  const botPolicyView = $derived(
    resolveEffectivePolicyView({
      surface: "bot",
      config: {
        toolPosture: currentPosture,
        askBeforeRiskyTools: askRisky,
        role: entry.role,
        tools: entry.policySummary?.allowedTools ?? [],
      },
      mcpServers: mcpServers.map((m) => ({
        serverId: m.serverId,
        name: m.name,
        enabled: m.enabled,
        toolCount: m.tools.length,
      })),
    }),
  );

  function toggleSection(key: ExpandedSection): void {
    const nextOpen = !expanded[key];
    expanded = { ...expanded, [key]: nextOpen };
    if (nextOpen && key === "model") {
      draftProvider = entry.provider ?? "anthropic";
      draftModel = entry.model ?? "";
      void loadProviders().then((list) => {
        providers = list.map((p) => ({ value: p.id, label: p.label }));
      });
      void loadModelsFor(draftProvider, Boolean(draftModel.trim()));
    } else if (nextOpen && key === "iterations") {
      draftMaxIter = String(currentMaxIter);
      maxIterError = "";
    } else if (nextOpen && key === "budget") {
      draftCostLimit = entry.budget?.costLimit !== undefined ? String(entry.budget.costLimit) : "";
      draftTokenLimit = entry.budget?.tokenLimit !== undefined ? String(entry.budget.tokenLimit) : "";
      budgetError = "";
    }
  }

  async function loadModelsFor(targetProvider: string, preserveCurrent: boolean): Promise<void> {
    const seq = ++modelReqSeq;
    loadingModels = true;
    modelNote = "";
    const result = await fetchModelsForProvider(targetProvider);
    if (seq !== modelReqSeq) return;
    loadingModels = false;
    modelOptions = result.options.map(modelSelectOption);
    modelNote = result.note ?? result.error ?? "";
    if (preserveCurrent && draftModel.trim()) return;
    if (result.default) draftModel = result.default;
    else if (result.options.length > 0) draftModel = result.options[0]!.value;
    else draftModel = "";
  }

  function onProviderChange(nextProvider: string): void {
    draftProvider = nextProvider;
    draftModel = "";
    void loadModelsFor(nextProvider, false);
  }

  async function loadMemory(agentId: string, signal?: AbortSignal): Promise<void> {
    memoryLoading = true;
    memoryError = "";
    try {
      memoryListing = await fetchMemory(agentId, undefined, fetch, signal);
    } catch (err) {
      if (signal?.aborted) return;
      memoryError = err instanceof Error ? err.message : "Could not load memory.";
    } finally {
      if (!signal?.aborted) memoryLoading = false;
    }
  }

  $effect(() => {
    const agentId = entry.id;
    const ctrl = new AbortController();
    untrack(() => {
      void loadMemory(agentId, ctrl.signal);
      void fetchAgentSkills(agentId, fetch, ctrl.signal)
        .then((res) => { if (!ctrl.signal.aborted) skillsListing = res; })
        .catch(() => { if (!ctrl.signal.aborted) skillsListing = null; });
      void fetchBotMcpServers(undefined, fetch, ctrl.signal)
        .then((res) => { if (!ctrl.signal.aborted) mcpServers = res; })
        .catch(() => { if (!ctrl.signal.aborted) mcpServers = []; });
      void fetchBotBudgets(undefined, fetch, ctrl.signal)
        .then((res) => { if (!ctrl.signal.aborted) budgets = res; })
        .catch(() => { if (!ctrl.signal.aborted) budgets = []; });
    });
    return () => ctrl.abort();
  });

  async function saveModel(): Promise<void> {
    savingKey = "model";
    const res = await autonomicsStore.update(entry.id, {
      provider: draftProvider,
      model: draftModel.trim() || null,
    });
    savingKey = null;
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    expanded = { ...expanded, model: false };
    onnotice?.({ tone: "ok", text: `Updated model to ${formatAgentModelSummary(res.data.autonomic)}.` });
  }

  async function saveMaxIterations(): Promise<void> {
    const checked = validateMaxIterationsInput(draftMaxIter);
    if (!checked.ok) {
      maxIterError = checked.error;
      return;
    }
    maxIterError = "";
    savingKey = "iterations";
    const res = await autonomicsStore.update(entry.id, { maxIterations: checked.value });
    savingKey = null;
    if (!res.ok) {
      maxIterError = res.error;
      return;
    }
    expanded = { ...expanded, iterations: false };
    onnotice?.({ tone: "ok", text: `Updated max iterations to ${checked.value}.` });
  }

  async function handleToggleActive(nextActive: boolean): Promise<void> {
    const res = await autonomicsStore.update(entry.id, { enabled: nextActive });
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    onnotice?.({ tone: "ok", text: nextActive ? `${entry.id} active.` : `${entry.id} paused.` });
  }

  async function handleToggleDynamicSubAgents(nextEnabled: boolean): Promise<void> {
    const res = await autonomicsStore.update(entry.id, { dynamicSubAgents: nextEnabled });
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    onnotice?.({
      tone: "ok",
      text: nextEnabled ? "Dynamic subagents enabled." : "Dynamic subagents disabled.",
    });
  }

  async function handlePostureChange(nextPosture: AutonomicPosture): Promise<void> {
    if (busy || savingKey === "posture" || nextPosture === currentPosture) return;
    savingKey = "posture";
    const res = await autonomicsStore.update(entry.id, {
      toolPosture: nextPosture,
      autonomy: postureToAutonomy(nextPosture),
    });
    savingKey = null;
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    onnotice?.({ tone: "ok", text: `Tool posture set to ${postureLabel(null, nextPosture)}.` });
  }

  async function handleToggleApprovals(nextAsk: boolean): Promise<void> {
    const res = await autonomicsStore.update(entry.id, { askBeforeRiskyTools: nextAsk });
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    onnotice?.({
      tone: "ok",
      text: nextAsk ? "Risky tool approvals enabled." : "Risky tool approvals disabled.",
    });
  }

  async function saveBudget(): Promise<void> {
    budgetError = "";
    const costTrim = draftCostLimit.trim();
    const tokTrim = draftTokenLimit.trim();
    const costLimit = costTrim ? Number(costTrim) : undefined;
    const tokenLimit = tokTrim ? Number(tokTrim) : undefined;
    if (costLimit !== undefined && (!Number.isFinite(costLimit) || costLimit <= 0)) {
      budgetError = "Cost limit must be a positive dollar amount.";
      return;
    }
    if (tokenLimit !== undefined && (!Number.isFinite(tokenLimit) || tokenLimit <= 0)) {
      budgetError = "Token limit must be a positive integer.";
      return;
    }
    savingKey = "budget";
    const budgetPayload =
      costLimit === undefined && tokenLimit === undefined
        ? null
        : {
            ...(costLimit !== undefined ? { costLimit } : {}),
            ...(tokenLimit !== undefined ? { tokenLimit: Math.floor(tokenLimit) } : {}),
          };
    const res = await autonomicsStore.update(entry.id, { budget: budgetPayload });
    savingKey = null;
    if (!res.ok) {
      budgetError = res.error;
      return;
    }
    expanded = { ...expanded, budget: false };
    onnotice?.({ tone: "ok", text: "Updated per-run budget cap." });
  }

  async function handleToggleMuted(nextMuted: boolean): Promise<void> {
    const res = await autonomicsStore.update(entry.id, { notifications: { muted: nextMuted } });
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    onnotice?.({
      tone: "ok",
      text: nextMuted ? `Notifications muted for ${entry.id}.` : `Notifications active for ${entry.id}.`,
    });
  }
</script>

<div class="bs-root" data-testid="bot-settings-panel">
  <!-- ── 1. Agent ── -->
  <section class="bs-group" aria-labelledby="bs-h-agent" data-testid="bot-settings-agent">
    <h2 id="bs-h-agent" class="bs-group-title">Agent</h2>
    <div class="bs-card">
      <div class="bs-item">
        <button
          type="button"
          class="bs-row-btn"
          aria-expanded={Boolean(expanded.model)}
          onclick={() => toggleSection("model")}
          data-testid="bs-row-model"
        >
          <span class="bs-ico"><Icon name="model" size="sm" /></span>
          <span class="bs-label-col">
            <span class="bs-row-title">Provider &amp; model</span>
            <span class="bs-row-sub">Default model for scheduled and triggered runs</span>
          </span>
          <span class="bs-summary-mono" use:tooltip={modelSummary}>{modelSummary}</span>
          <span class="bs-chev" class:open={Boolean(expanded.model)}><Icon name="chevron" size="sm" /></span>
        </button>
        {#if expanded.model}
          <div class="bs-drawer" data-testid="bs-drawer-model">
            <div class="bs-two-col">
              <Field id="bs-provider-{entry.id}" label="Provider">
                <Select
                  id="bs-provider-{entry.id}"
                  value={draftProvider}
                  options={providers}
                  onchange={onProviderChange}
                  data-testid="bs-provider-select"
                />
              </Field>
              <Field
                id="bs-model-{entry.id}"
                label="Model"
                hint={loadingModels ? "Loading models…" : modelNote || (modelOptions.length === 0 ? "Enter a model id" : undefined)}
              >
                {#if modelOptions.length > 0}
                  <Select
                    id="bs-model-{entry.id}"
                    bind:value={draftModel}
                    options={modelOptions}
                    placeholder="Select a model"
                    data-testid="bs-model-select"
                  />
                {:else}
                  <Input
                    id="bs-model-{entry.id}"
                    bind:value={draftModel}
                    mono
                    placeholder="Model identifier"
                    data-testid="bs-model-input"
                  />
                {/if}
              </Field>
            </div>
            <div class="bs-drawer-actions">
              <Button size="sm" variant="ghost" onclick={() => { expanded = { ...expanded, model: false }; }}>
                Cancel
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon="check"
                disabled={savingKey === "model"}
                onclick={() => void saveModel()}
                data-testid="bs-save-model"
              >
                {savingKey === "model" ? "Saving…" : "Save model"}
              </Button>
            </div>
          </div>
        {/if}
      </div>

      <BotStrategyTierRow {entry} {onnotice} />

      <div class="bs-item">
        <button
          type="button"
          class="bs-row-btn"
          aria-expanded={Boolean(expanded.iterations)}
          onclick={() => toggleSection("iterations")}
          data-testid="bs-row-iterations"
        >
          <span class="bs-ico"><Icon name="steps" size="sm" /></span>
          <span class="bs-label-col">
            <span class="bs-row-title">Max iterations</span>
            <span class="bs-row-sub">Upper bound on reasoning steps per run</span>
          </span>
          <span class="bs-summary-mono">{currentMaxIter} iterations</span>
          <span class="bs-chev" class:open={Boolean(expanded.iterations)}><Icon name="chevron" size="sm" /></span>
        </button>
        {#if expanded.iterations}
          <div class="bs-drawer" data-testid="bs-drawer-iterations">
            <div class="bs-inline-field">
              <Field id="bs-max-iter-{entry.id}" label="Iterations (1–200)" error={maxIterError || undefined}>
                <Input
                  id="bs-max-iter-{entry.id}"
                  bind:value={draftMaxIter}
                  mono
                  invalid={Boolean(maxIterError)}
                  placeholder="25"
                  data-testid="bs-max-iter-input"
                />
              </Field>
              <div class="bs-drawer-actions">
                <Button size="sm" variant="ghost" onclick={() => { expanded = { ...expanded, iterations: false }; }}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon="check"
                  disabled={savingKey === "iterations"}
                  onclick={() => void saveMaxIterations()}
                  data-testid="bs-save-iterations"
                >
                  {savingKey === "iterations" ? "Saving…" : "Save"}
                </Button>
              </div>
            </div>
          </div>
        {/if}
      </div>

      <div class="bs-item" data-testid="bs-row-dynamic-subagents">
        <div class="bs-row-static">
          <span class="bs-ico"><Icon name="agents" size="sm" /></span>
          <span class="bs-label-col">
            <span class="bs-row-title">Dynamic subagents</span>
            <span class="bs-row-sub">Allow this bot to spawn child subagent workers at runtime</span>
          </span>
          <div class="bs-row-control">
            <Switch
              id="bs-dynamic-subagents-{entry.id}"
              label={dynamicSubAgentsEnabled ? "Enabled" : "Disabled"}
              checked={dynamicSubAgentsEnabled}
              disabled={busy}
              onchange={(checked) => void handleToggleDynamicSubAgents(checked)}
            />
          </div>
        </div>
      </div>

      <div class="bs-item">
        <div class="bs-row-static">
          <span class="bs-ico"><Icon name="power" size="sm" /></span>
          <span class="bs-label-col">
            <span class="bs-row-title">Active</span>
            <span class="bs-row-sub">Paused autonomics stay saved without running on schedule</span>
          </span>
          <div class="bs-row-control">
            <Switch
              id="bs-active-{entry.id}"
              label={isActive ? "Active" : "Paused"}
              checked={isActive}
              disabled={busy}
              onchange={(checked) => void handleToggleActive(checked)}
            />
          </div>
        </div>
      </div>
    </div>
  </section>

  <!-- ── 2. Permissions ── -->
  <section class="bs-group" aria-labelledby="bs-h-permissions" data-testid="bot-settings-permissions">
    <h2 id="bs-h-permissions" class="bs-group-title">Permissions</h2>
    <div class="bs-card">
      <div class="bs-item">
        <div class="bs-row-stack">
          <div class="bs-row-head-inline">
            <span class="bs-ico"><Icon name="lock" size="sm" /></span>
            <span class="bs-label-col">
              <span class="bs-row-title">Tool posture</span>
              <span class="bs-row-sub">Controls which tools are visible and how mutating calls are gated</span>
            </span>
            <Badge tone={currentPosture === "auto" || currentPosture === "answer-for-me" ? "accent" : currentPosture === "read-only" ? "io" : "neutral"}>
              {postureLabel(entry.policySummary, currentPosture)}
            </Badge>
          </div>
          <div class="bs-posture-wrap">
            <EffectivePolicyStrip view={botPolicyView} compact testId="bs-policy-strip" />
            <PostureControl
              value={currentPosture}
              surface="bot"
              view={botPolicyView}
              onchange={(v) => void handlePostureChange(v)}
              testId="bs-tool-posture"
            />
          </div>
        </div>
      </div>

      <div class="bs-item">
        <div class="bs-row-static">
          <span class="bs-ico"><Icon name="check-circle" size="sm" /></span>
          <span class="bs-label-col">
            <span class="bs-row-title">Approval policy</span>
            <span class="bs-row-sub">{approvalSummary}</span>
          </span>
          <div class="bs-row-control">
            <Switch
              id="bs-approvals-{entry.id}"
              label={currentPosture === "read-only" ? "Blocked" : askRisky ? "On" : "Off"}
              checked={currentPosture === "read-only" ? true : askRisky}
              disabled={busy || currentPosture === "read-only"}
              onchange={(checked) => void handleToggleApprovals(checked)}
            />
          </div>
        </div>
      </div>

      <div class="bs-item">
        <button
          type="button"
          class="bs-row-btn"
          aria-expanded={Boolean(expanded.budget)}
          onclick={() => toggleSection("budget")}
          data-testid="bs-row-budget"
        >
          <span class="bs-ico"><Icon name="signal" size="sm" /></span>
          <span class="bs-label-col">
            <span class="bs-row-title">Budget &amp; spend cap</span>
            <span class="bs-row-sub">Per-run limits and active daily/monthly guardrails</span>
          </span>
          <span class="bs-summary-mono" use:tooltip={budgetSummary}>{budgetSummary}</span>
          <span class="bs-chev" class:open={Boolean(expanded.budget)}><Icon name="chevron" size="sm" /></span>
        </button>
        {#if expanded.budget}
          <div class="bs-drawer" data-testid="bs-drawer-budget">
            {#if budgetError}
              <p class="bs-err" role="alert">{budgetError}</p>
            {/if}
            <div class="bs-two-col">
              <Field id="bs-cost-limit-{entry.id}" label="Per-run cost cap (USD)" hint="Blank for no per-run cap">
                <Input
                  id="bs-cost-limit-{entry.id}"
                  bind:value={draftCostLimit}
                  mono
                  placeholder="1.50"
                  data-testid="bs-cost-limit-input"
                />
              </Field>
              <Field id="bs-token-limit-{entry.id}" label="Per-run token cap" hint="Blank for no token cap">
                <Input
                  id="bs-token-limit-{entry.id}"
                  bind:value={draftTokenLimit}
                  mono
                  placeholder="64000"
                  data-testid="bs-token-limit-input"
                />
              </Field>
            </div>
            <div class="bs-drawer-foot">
              <a class="bs-link" href="/settings#budgets">Manage desk &amp; agent budgets</a>
              <div class="bs-drawer-actions">
                <Button size="sm" variant="ghost" onclick={() => { expanded = { ...expanded, budget: false }; }}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon="check"
                  disabled={savingKey === "budget"}
                  onclick={() => void saveBudget()}
                  data-testid="bs-save-budget"
                >
                  {savingKey === "budget" ? "Saving…" : "Save caps"}
                </Button>
              </div>
            </div>
          </div>
        {/if}
      </div>

      <BotEgressPolicyRow {entry} {onnotice} />
      <BotAuditLogRow agentId={entry.id} />
    </div>
  </section>

  <!-- ── 3. Triggers & Schedule ── -->
  {#if !hideTriggers}
  <section class="bs-group" aria-labelledby="bs-h-triggers" data-testid="bot-settings-triggers">
    <h2 id="bs-h-triggers" class="bs-group-title">Triggers &amp; schedule</h2>
    <div class="bs-card">
      <div class="bs-item">
        <button
          type="button"
          class="bs-row-btn"
          aria-expanded={Boolean(expanded.triggers)}
          onclick={() => toggleSection("triggers")}
          data-testid="bs-row-triggers"
        >
          <span class="bs-ico"><Icon name="bolt" size="sm" /></span>
          <span class="bs-label-col">
            <span class="bs-row-title">Schedules, events &amp; webhooks</span>
            <span class="bs-row-sub">Add, toggle, or dry-run triggers with 0-token Test-Fire</span>
          </span>
          <Badge tone={triggers.length > 0 ? "accent" : "neutral"} data>
            {triggers.length} {triggers.length === 1 ? "trigger" : "triggers"}
          </Badge>
          <span class="bs-chev" class:open={Boolean(expanded.triggers)}><Icon name="chevron" size="sm" /></span>
        </button>
        {#if expanded.triggers}
          <div class="bs-drawer bs-drawer-triggers">
            <TriggersPanel
              {triggers}
              {firings}
              scopedAutonomicId={entry.id}
              busyById={triggersBusyById}
              {autonomicNames}
              {onnotice}
            />
          </div>
        {/if}
      </div>
    </div>
  </section>
  {/if}

  <!-- ── 4. Soul & Memory ── -->
  <BotSoulMemoryCard
    {entry}
    {memoryListing}
    {memoryLoading}
    {memoryError}
    onrefreshMemory={() => void loadMemory(entry.id)}
    {onnotice}
  />

  <!-- ── 5. Access ── -->
  <BotAccessCard {entry} {mcpServers} {skillsListing} {onnotice} />

  <!-- ── 6. Notifications ── -->
  <section class="bs-group" aria-labelledby="bs-h-notifications" data-testid="bot-settings-notifications">
    <h2 id="bs-h-notifications" class="bs-group-title">Notifications</h2>
    <div class="bs-card">
      <div class="bs-item">
        <div class="bs-row-static">
          <span class="bs-ico"><Icon name="bell" size="sm" /></span>
          <span class="bs-label-col">
            <span class="bs-row-title">Mute notifications</span>
            <span class="bs-row-sub">Silence desktop alerts and banners for {entry.id}</span>
          </span>
          <div class="bs-row-control">
            <Switch
              id="bs-mute-{entry.id}"
              label={notifSummary}
              checked={isMuted}
              disabled={busy}
              onchange={(checked) => void handleToggleMuted(checked)}
            />
          </div>
        </div>
      </div>
    </div>
  </section>
</div>

<style>
  .bs-root { display: flex; flex-direction: column; gap: 20px; width: 100%; min-width: 0; max-width: 860px; }
  .bs-group { display: flex; flex-direction: column; gap: 8px; }
  .bs-group-title {
    margin: 0; font-size: var(--cortex-t-sm); font-weight: 600;
    color: var(--cortex-text-2); padding-left: 2px;
  }
  .bs-card {
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1); overflow: hidden;
  }
  .bs-item:not(:last-child) { border-bottom: 1px solid var(--cortex-line); }
  .bs-row-btn, .bs-row-static {
    width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px 16px;
    text-align: left; background: transparent; border: 0; color: inherit;
    font-family: var(--cortex-font-ui); box-sizing: border-box;
  }
  .bs-row-btn { cursor: pointer; transition: background var(--cortex-d-fast) ease; }
  .bs-row-btn:hover { background: var(--cortex-surface-2); }
  .bs-row-stack { display: flex; flex-direction: column; gap: 10px; padding: 12px 16px; }
  .bs-row-head-inline { display: flex; align-items: center; gap: 12px; min-width: 0; }
  .bs-posture-wrap { padding-left: 40px; }
  .bs-ico {
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; flex: none; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); color: var(--cortex-text-2);
  }
  .bs-label-col { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
  .bs-row-title { font-size: var(--cortex-t-sm); font-weight: 500; color: var(--cortex-text); }
  .bs-row-sub { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .bs-summary-mono {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2);
    max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 1;
  }
  .bs-row-control { flex: none; display: flex; align-items: center; }
  .bs-chev {
    display: inline-flex; align-items: center; color: var(--cortex-text-3); flex: none;
    transition: transform var(--cortex-d-fast) var(--cortex-ease-out);
  }
  .bs-chev.open { transform: rotate(90deg); color: var(--cortex-text-2); }
  .bs-drawer {
    display: flex; flex-direction: column; gap: 12px;
    padding: 14px 16px 16px 56px; border-top: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
  }
  .bs-drawer-triggers { padding: 14px 16px 16px; }
  .bs-two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .bs-inline-field {
    display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .bs-inline-field > :global(:first-child) { flex: 1 1 180px; max-width: 240px; }
  .bs-drawer-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
  .bs-drawer-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .bs-link { font-size: var(--cortex-t-xs); color: var(--cortex-accent); text-decoration: none; }
  .bs-link:hover { text-decoration: underline; }
  .bs-err { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
  @media (max-width: 680px) {
    .bs-drawer { padding: 12px 14px 14px; }
    .bs-posture-wrap { padding-left: 0; }
    .bs-two-col { grid-template-columns: 1fr; }
    .bs-summary-mono { max-width: 140px; }
  }
</style>
