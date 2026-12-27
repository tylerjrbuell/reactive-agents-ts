<script lang="ts">
  /**
   * Unified Trust, Approvals & Judge panel shared across Chat Session Config, Lab Builder,
   * Saved Agents, Autonomics, and Settings.
   *
   * Combines:
   * - Effective approval behavior summary from `resolveEffectivePolicyView`
   * - `Ask before risky tools` + `Detach` (pause) vs `Block` (refuse) + shell command rules
   * - `Answer-for-me` Judge backend settings (`judgment.enabled`, backend, model, timeout)
   * - Live Wave B `TrustRulesPanel` (list / revoke / renew / add `TrustGrant` rules)
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import TrustRulesPanel from "$lib/components/settings/TrustRulesPanel.svelte";
  import {
    APPROVAL_MODE_LABEL,
    addRule,
    removeRule,
    ruleMatchesNothing,
    type ApprovalMode,
    type ApprovalPolicyConfig,
  } from "$lib/approval-policy.js";
  import {
    JUDGMENT_BACKEND_OPTIONS,
    type JudgmentBackendChoice,
    type JudgmentFormConfig,
  } from "$lib/judgment-config.js";
  import {
    resolveEffectivePolicyView,
    type EffectivePolicyView,
    type PolicySurface,
  } from "$lib/effective-policy.js";
  import type { AgentConfig } from "$lib/types/agent-config.js";
  import type { TrustGrantWire, TrustSuggestionWire } from "$lib/trust-rules.js";

  interface Props {
    config: AgentConfig;
    surface?: PolicySurface;
    view?: EffectivePolicyView;
    /** Hide embedded TrustRulesPanel when rendered inside a surface that already renders it separately. */
    hideTrustRules?: boolean;
    /** Optional pre-seeded grants for SSR tests. */
    initialGrants?: readonly TrustGrantWire[];
    initialSuggestions?: readonly TrustSuggestionWire[];
    skipTrustLoad?: boolean;
    compact?: boolean;
  }

  let {
    config = $bindable(),
    surface = "chat",
    view: providedView,
    hideTrustRules = false,
    initialGrants,
    initialSuggestions,
    skipTrustLoad = false,
    compact = false,
  }: Props = $props();

  const effectiveView = $derived(
    providedView ??
      resolveEffectivePolicyView({
        surface,
        config,
      }),
  );

  const policy = $derived<ApprovalPolicyConfig>(
    config.approvalPolicy ?? { mode: "detach", tools: [], commands: [] },
  );
  const asks = $derived(config.askBeforeRiskyTools !== false);
  const judgment = $derived<JudgmentFormConfig>(config.judgment ?? { enabled: false });
  const isReadOnly = $derived(effectiveView.posture === "read-only");
  const isHeadless = $derived(surface === "bot");

  let ruleDraft = $state("");

  function updatePolicy(patch: Partial<ApprovalPolicyConfig>): void {
    config = { ...config, approvalPolicy: { ...policy, ...patch } };
  }

  function updateJudgment(patch: Partial<JudgmentFormConfig>): void {
    config = { ...config, judgment: { ...judgment, ...patch } };
  }

  function handleAddRule(): void {
    if (!ruleDraft.trim() || ruleMatchesNothing(ruleDraft)) return;
    updatePolicy({ commands: addRule(policy.commands, ruleDraft) });
    ruleDraft = "";
  }
</script>

<div class="tap" class:compact data-testid="trust-and-approvals-panel">
  <!-- Effective behavior banner -->
  <div class="tap-summary" data-testid="approval-effective-summary">
    <div class="tap-sum-head">
      <span class="tap-title">
        <Icon name={effectiveView.approval.judgeEnabled ? "goal" : "lock"} size="sm" />
        <span>Effective approval behavior</span>
      </span>
      <Badge tone={isReadOnly ? "io" : effectiveView.approval.asksApproval ? "accent" : "neutral"}>
        {effectiveView.approval.label}
      </Badge>
    </div>
    <p class="tap-detail">{effectiveView.approval.detail}</p>
  </div>

  <!-- Approval mode + Ask before risky + shell rules -->
  <div class="tap-grid">
    <div class="tap-card">
      <div class="tap-card-head">
        <span class="tap-subhead">Approval gate</span>
        {#if !isHeadless}
          <div class="tap-mode-seg" role="radiogroup" aria-label="When approval is required">
            {#each ["detach", "block"] as const as mode (mode)}
              <button
                type="button"
                role="radio"
                aria-checked={policy.mode === mode}
                class="tap-seg-btn"
                class:active={policy.mode === mode}
                disabled={isReadOnly || !effectiveView.enableTools}
                onclick={() => updatePolicy({ mode: mode as ApprovalMode })}
                data-testid="approval-mode-{mode}"
              >
                {mode === "detach" ? "Detach (ask me)" : "Block (refuse)"}
              </button>
            {/each}
          </div>
        {:else}
          <Badge tone="neutral">Headless · Block</Badge>
        {/if}
      </div>

      <Switch
        id="tap-ask-risky"
        label={isReadOnly ? "Blocked fail-closed (read-only)" : "Ask before risky tools"}
        hint={isReadOnly
          ? "Read-only posture denies non-read calls without pausing."
          : APPROVAL_MODE_LABEL[policy.mode].detail}
        checked={isReadOnly ? true : asks}
        disabled={isReadOnly || !effectiveView.enableTools}
        onchange={(checked) => (config = { ...config, askBeforeRiskyTools: checked })}
      />

      <div class="tap-rules">
        <label for="tap-cmd-rule" class="tap-label">Extra shell command rules</label>
        <div class="tap-rule-input">
          <input
            id="tap-cmd-rule"
            type="text"
            class="cx-control tap-mono"
            placeholder="e.g. git push"
            disabled={isReadOnly || !effectiveView.enableTools}
            bind:value={ruleDraft}
            onkeydown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddRule();
              }
            }}
          />
          <Button
            size="sm"
            disabled={!ruleDraft.trim() || ruleMatchesNothing(ruleDraft) || isReadOnly}
            onclick={handleAddRule}
          >
            Add
          </Button>
        </div>
        {#if policy.commands.length > 0}
          <ul class="tap-rule-list" aria-label="Shell command approval rules">
            {#each policy.commands as rule (rule)}
              <li class="tap-rule-chip">
                <span>{rule}</span>
                <button
                  type="button"
                  aria-label="Remove {rule}"
                  onclick={() => updatePolicy({ commands: removeRule(policy.commands, rule) })}
                >
                  <Icon name="x" size="sm" />
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </div>

    <!-- Answer-for-me Judge backend -->
    <div class="tap-card" data-testid="judge-backend-card">
      <div class="tap-card-head">
        <span class="tap-subhead">Answer-for-me Judge</span>
        <Badge tone={effectiveView.approval.judgeEnabled ? "accent" : "neutral"}>
          {effectiveView.approval.judgeLabel}
        </Badge>
      </div>

      <Switch
        id="tap-judge-enabled"
        label="Enable judgment backend"
        hint="Used by Answer-for-me approvals and typed agent.judge() calls. Red lines always escalate to you."
        checked={judgment.enabled}
        onchange={(checked) => updateJudgment({ enabled: checked })}
      />

      {#if judgment.enabled || effectiveView.posture === "answer-for-me"}
        <div class="tap-judge-fields">
          <div class="tap-field">
            <label for="tap-judge-backend" class="tap-label">Backend</label>
            <Select
              id="tap-judge-backend"
              value={judgment.backend ?? "auto"}
              options={JUDGMENT_BACKEND_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
              onchange={(v) =>
                updateJudgment({
                  enabled: true,
                  backend: v === "auto" ? undefined : (v as JudgmentBackendChoice),
                })}
            />
          </div>
          <div class="tap-field">
            <label for="tap-judge-model" class="tap-label">Judge model (optional)</label>
            <input
              id="tap-judge-model"
              type="text"
              class="cx-control tap-mono"
              placeholder="backend default"
              value={judgment.model ?? ""}
              oninput={(e) =>
                updateJudgment({
                  enabled: true,
                  model: (e.currentTarget as HTMLInputElement).value,
                })}
            />
          </div>
        </div>
      {/if}
    </div>
  </div>

  <!-- Wave B TrustGrant rules list/revoke/add -->
  {#if !hideTrustRules}
    <div class="tap-grants" data-testid="tap-trust-rules-wrap">
      <div class="tap-grants-head">
        <span class="tap-subhead">Scoped trust rules</span>
        <span class="tap-detail-sm">Active allow grants skip both the human card and judge round-trip.</span>
      </div>
      <TrustRulesPanel
        {initialGrants}
        {initialSuggestions}
        skipLoad={skipTrustLoad}
      />
    </div>
  {/if}
</div>

<style>
  .tap {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .tap-summary {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
  }
  .tap-sum-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .tap-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .tap-detail {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    line-height: 1.4;
  }
  .tap-detail-sm {
    font-size: 11px;
    color: var(--cortex-text-3);
  }
  .tap-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
  .tap-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-radius: var(--cortex-r-panel);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    min-width: 0;
  }
  .tap-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }
  .tap-subhead {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .tap-mode-seg {
    display: inline-flex;
    gap: 2px;
    padding: 2px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
  }
  .tap-seg-btn {
    height: 22px;
    padding: 0 7px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--cortex-text-2);
    font: inherit;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
  }
  .tap-seg-btn.active {
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    font-weight: 500;
  }
  .tap-seg-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .tap-rules,
  .tap-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .tap-label {
    font-size: 11px;
    font-weight: 500;
    color: var(--cortex-text-2);
  }
  .tap-rule-input {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .tap-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    min-width: 0;
    flex: 1;
  }
  .tap-rule-list {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .tap-rule-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text);
  }
  .tap-rule-chip button {
    display: inline-flex;
    border: 0;
    padding: 0;
    background: transparent;
    color: var(--cortex-text-3);
    cursor: pointer;
  }
  .tap-judge-fields {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .tap-grants {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border-radius: var(--cortex-r-panel);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
  }
  .tap-grants-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
  }
  @media (max-width: 720px) {
    .tap-grid,
    .tap-judge-fields {
      grid-template-columns: 1fr;
    }
  }
</style>
