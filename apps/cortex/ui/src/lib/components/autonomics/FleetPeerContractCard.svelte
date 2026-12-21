<script lang="ts">
  /**
   * Per-peer delegation contract card inside the `Team & Routing` tab
   * (Issue #470, Slice B-2). Enforces monotonic `child ⊆ parent` posture
   * narrowing, carved-out budget cap, allowed verbs, and approval gate toggle.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { postureLabel, type AutonomicEntry, type ToolPosture } from "$lib/autonomics.js";
  import {
    DELEGATION_VERBS,
    isPostureNarrowerOrEqual,
    narrowingBadgeLabel,
    type DelegationVerb,
  } from "$lib/fleet-team.js";

  export interface PeerDraft {
    enabled: boolean;
    allowedVerbs: DelegationVerb[];
    maxCostUsd: string;
    toolPosture: ToolPosture;
    requireApproval: boolean;
  }

  interface Props {
    peer: AutonomicEntry;
    parentPosture: ToolPosture;
    draft: PeerDraft;
    onToggle: () => void;
    onCostChange: (value: string) => void;
    onPostureChange: (value: string) => void;
    onToggleApproval: () => void;
    onToggleVerb: (verb: DelegationVerb) => void;
  }

  const {
    peer,
    parentPosture,
    draft,
    onToggle,
    onCostChange,
    onPostureChange,
    onToggleApproval,
    onToggleVerb,
  }: Props = $props();

  const narrowedOk = $derived(isPostureNarrowerOrEqual(parentPosture, draft.toolPosture));

  const postureOptions = $derived.by(() => {
    const all: Array<{ value: ToolPosture; label: string; description: string }> = [
      { value: "read-only", label: "Read-only", description: "Inspect & search only" },
      { value: "explicit", label: "Explicit", description: "Scoped allowlist" },
      { value: "auto", label: "Auto", description: "Discover + approval on mutations" },
    ];
    return all.map((opt) => {
      const allowed = isPostureNarrowerOrEqual(parentPosture, opt.value);
      return {
        value: opt.value,
        label: allowed ? opt.label : `${opt.label} (blocked by parent)`,
        description: allowed ? opt.description : `Requires parent ≥ ${opt.label}`,
        disabled: !allowed,
      };
    });
  });
</script>

<li class="peer-item" class:peer-enabled={draft.enabled} data-testid="peer-contract-{peer.id}">
  <div class="peer-header">
    <button
      type="button"
      class="peer-toggle"
      role="switch"
      aria-checked={draft.enabled}
      onclick={onToggle}
      data-testid="peer-toggle-{peer.id}"
    >
      <span class="toggle-track" class:on={draft.enabled}>
        <span class="toggle-thumb"></span>
      </span>
      <span class="peer-identity">
        <span class="peer-name">{peer.name || peer.id}</span>
        <span class="peer-mono">
          {peer.model || peer.provider || "default"}{#if peer.tierProfile} · {peer.tierProfile}{/if}
        </span>
      </span>
    </button>
    <div class="peer-meta">
      <Badge tone="neutral">{postureLabel(peer.policySummary, peer.toolPosture)}</Badge>
      <Badge tone={peer.status === "paused" ? "neutral" : "ok"}>
        {peer.status === "paused" ? "Paused" : "Active"}
      </Badge>
    </div>
  </div>

  {#if draft.enabled}
    <div class="contract-grid" data-testid="peer-contract-fields-{peer.id}">
      <div class="contract-field">
        <label for="peer-cost-{peer.id}" class="field-label">Carved-out budget (USD)</label>
        <div class="cost-input-wrap">
          <span class="cost-prefix" aria-hidden="true">$</span>
          <input
            id="peer-cost-{peer.id}"
            type="number"
            step="0.01"
            min="0.01"
            class="cx-control cost-input"
            value={draft.maxCostUsd}
            oninput={(e) => onCostChange(e.currentTarget.value)}
            data-testid="peer-budget-{peer.id}"
          />
        </div>
      </div>

      <div class="contract-field">
        <label for="peer-posture-{peer.id}" class="field-label">Narrowed posture</label>
        <Select
          id="peer-posture-{peer.id}"
          value={draft.toolPosture}
          options={postureOptions}
          onchange={onPostureChange}
          data-testid="peer-posture-{peer.id}"
        />
      </div>

      <div class="contract-field">
        <span class="field-label">Approval gate</span>
        <button
          type="button"
          class="gate-toggle-btn"
          class:gated={draft.requireApproval}
          onclick={onToggleApproval}
          data-testid="peer-approval-{peer.id}"
        >
          <Icon name={draft.requireApproval ? "lock" : "unlock"} size="sm" />
          <span>{draft.requireApproval ? "DecisionGate" : "Auto"}</span>
        </button>
      </div>

      <div class="contract-field contract-verbs">
        <span class="field-label">Allowed verbs</span>
        <div class="verb-pills">
          {#each DELEGATION_VERBS as verb (verb.id)}
            {@const active = draft.allowedVerbs.includes(verb.id)}
            <button
              type="button"
              class="verb-pill"
              class:active
              aria-pressed={active}
              use:tooltip={verb.description}
              onclick={() => onToggleVerb(verb.id)}
              data-testid="peer-verb-{peer.id}-{verb.id}"
            >
              {verb.label}
            </button>
          {/each}
        </div>
      </div>

      <div class="contract-guard-row">
        <span
          class="guard-badge"
          class:guard-ok={narrowedOk}
          class:guard-bad={!narrowedOk}
          data-testid="peer-guard-{peer.id}"
        >
          <Icon name={narrowedOk ? "check-circle" : "alert"} size="sm" />
          <span>{narrowingBadgeLabel(parentPosture, draft.toolPosture)}</span>
        </span>
        <span class="guard-note">
          Carved-out spend &amp; verified Receipt enforced per leg.
        </span>
      </div>
    </div>
  {/if}
</li>

<style>
  .peer-item {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
    min-width: 0;
  }
  .peer-item.peer-enabled {
    border-color: var(--cortex-line-strong);
  }
  .peer-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .peer-toggle {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
    min-width: 0;
  }
  .toggle-track {
    width: 30px;
    height: 17px;
    border-radius: 999px;
    background: var(--cortex-surface-3);
    border: 1px solid var(--cortex-line-strong);
    position: relative;
    flex-shrink: 0;
    transition: background var(--cortex-d-fast) ease;
  }
  .toggle-track.on {
    background: var(--cortex-accent);
    border-color: var(--cortex-accent);
  }
  .toggle-thumb {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 11px;
    height: 11px;
    border-radius: 999px;
    background: var(--cortex-canvas);
    transition: transform var(--cortex-d-fast) ease;
  }
  .toggle-track.on .toggle-thumb {
    transform: translateX(13px);
  }
  .peer-identity {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .peer-name {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .peer-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .peer-meta {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .contract-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--cortex-line);
  }
  .contract-field {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }
  .contract-verbs {
    grid-column: 1 / -1;
  }
  .field-label {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .cost-input-wrap {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .cost-prefix {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
  .cost-input {
    width: 100%;
    height: 32px;
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
  }
  .gate-toggle-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-xs);
    cursor: pointer;
  }
  .gate-toggle-btn.gated {
    border-color: var(--cortex-warn);
    background: var(--cortex-warn-tint);
    color: var(--cortex-warn);
  }
  .verb-pills {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .verb-pill {
    padding: 4px 9px;
    border: 1px solid var(--cortex-line);
    border-radius: 999px;
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    cursor: pointer;
  }
  .verb-pill.active {
    border-color: var(--cortex-accent);
    background: var(--cortex-accent-tint);
    color: var(--cortex-text);
  }
  .contract-guard-row {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding-top: 4px;
  }
  .guard-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
  }
  .guard-badge.guard-ok {
    background: var(--cortex-ok-tint, var(--cortex-surface-2));
    color: var(--cortex-ok);
    border: 1px solid var(--cortex-line);
  }
  .guard-badge.guard-bad {
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    border: 1px solid var(--cortex-bad);
  }
  .guard-note {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  @media (max-width: 820px) {
    .contract-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
