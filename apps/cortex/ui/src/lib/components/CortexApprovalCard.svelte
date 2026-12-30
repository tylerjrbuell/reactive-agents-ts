<script lang="ts">
  /**
   * Revamped Bench-styled Cortex Approval Card (Item 341 Wave B).
   *
   * Wraps `@reactive-agents/svelte/components` `ApprovalCard` via its header,
   * parameters, and actions snippets while delegating batch checklist and split
   * menu controls to `ApprovalBatchList` and `ApprovalSplitActions`.
   */
  import { ApprovalCard } from "@reactive-agents/svelte/components";
  import {
    TRUST_TTL_PRESETS,
    approvalArgRows,
    approvalEffectLabelOf,
    approvalFullArgs,
    approvalToneOf,
    batchApproveButtonLabel,
    isDestructiveOrRugPull,
    pauseReasonCalloutOf,
    splitMcpApprovalTool,
    suggestGrantOptionsForApproval,
    type ApprovalDecision,
    type ApprovalGrantOption,
    type ApprovalRequest,
    type ParamMask,
    type TrustGrantApprovalPayloadWire,
    type TrustScopeWire,
  } from "@reactive-agents/ui-core";
  import type { BatchItemDecisionsWire } from "$lib/chat-approvals.js";
  import { isOutsideWorkspaceWriteApproval } from "$lib/approval-split-scope.js";
  import ApprovalBatchList from "$lib/components/ApprovalBatchList.svelte";
  import ApprovalSplitActions from "$lib/components/ApprovalSplitActions.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import type { IconName } from "$lib/icons.js";

  interface Props {
    approval: ApprovalRequest;
    busy?: ApprovalDecision | "dismiss" | undefined;
    busyText?: string | undefined;
    error?: string | undefined;
    mask?: ParamMask | undefined;
    scopeContext?: {
      readonly sessionId?: string;
      readonly botId?: string;
      readonly workspaceRoot?: string;
    };
    onApprove: (opts?: {
      readonly grant?: TrustGrantApprovalPayloadWire;
      readonly grants?: readonly TrustGrantApprovalPayloadWire[];
      readonly batchItemDecisions?: BatchItemDecisionsWire;
    }) => void;
    onDeny: (reason?: string) => void;
    onStopTurn?: (() => void) | undefined;
    onInspectSubAgent?: ((subAgentName: string) => void) | undefined;
  }

  const {
    approval,
    busy,
    busyText,
    error,
    mask,
    scopeContext,
    onApprove,
    onDeny,
    onStopTurn,
    onInspectSubAgent,
  }: Props = $props();

  const tone = $derived(approvalToneOf(approval));
  const effectLabel = $derived(approvalEffectLabelOf(approval));
  const callout = $derived(pauseReasonCalloutOf(approval));
  const blockedBroad = $derived(isDestructiveOrRugPull(approval));
  const mcpSplit = $derived(splitMcpApprovalTool(approval.toolName));
  const hasWorkspace = $derived(Boolean(scopeContext?.workspaceRoot?.trim()));
  const hasBot = $derived(Boolean(scopeContext?.botId));
  const grantOptions = $derived(suggestGrantOptionsForApproval(approval, { hasWorkspace }));
  const hasSplitMenu = $derived(!blockedBroad && grantOptions.length > 0);
  const outsideWorkspaceApproveOnce = $derived(
    !hasSplitMenu && isOutsideWorkspaceWriteApproval(approval, scopeContext?.workspaceRoot),
  );
  const batchItems = $derived(approval.batch?.items ?? []);
  const isBatch = $derived(batchItems.length > 1);

  const toolIcon = $derived<IconName>(
    mcpSplit
      ? "server"
      : approval.toolName === "shell-execute" || approval.toolName === "shell_execute"
        ? "shell"
        : approval.toolName.startsWith("file-")
          ? "file"
          : "tool",
  );
  const badgeTone = $derived<"neutral" | "warn" | "bad">(
    tone === "danger" ? "bad" : tone === "warn" ? "warn" : "neutral",
  );

  let batchOverrides = $state<Record<string, boolean>>({});
  const selectedBatchCount = $derived(
    isBatch ? batchItems.filter((it) => batchOverrides[it.gateId] ?? true).length : 1,
  );
  const primaryApproveLabel = $derived(batchApproveButtonLabel(approval.batch, selectedBatchCount));

  const argRows = $derived(approvalArgRows(approval.args, mask));
  const fullArgsText = $derived(approvalFullArgs(approval.args, mask));
  const shellCommand = $derived.by(() => {
    if (
      (approval.toolName === "shell-execute" || approval.toolName === "shell_execute") &&
      approval.args &&
      typeof approval.args === "object" &&
      !Array.isArray(approval.args)
    ) {
      const rec = approval.args as Record<string, unknown>;
      const raw = typeof rec.command === "string" ? rec.command : typeof rec.cmd === "string" ? rec.cmd : "";
      if (raw.trim()) return mask ? mask(raw.trim()) : raw.trim();
    }
    return "";
  });
  let argsExpanded = $state(false);
  let copied = $state(false);

  function buildBatchDecisions(): BatchItemDecisionsWire | undefined {
    if (!isBatch) return undefined;
    const out: Record<string, { readonly approve: boolean; readonly reason?: string }> = {};
    for (const item of batchItems) {
      const ok = batchOverrides[item.gateId] ?? true;
      out[item.gateId] = ok ? { approve: true } : { approve: false, reason: "Unchecked in batch approval" };
    }
    return out;
  }

  function handlePrimaryApprove(): void {
    const batchItemDecisions = buildBatchDecisions();
    if (isBatch && selectedBatchCount === 0) {
      onDeny("All calls unchecked in batch approval.");
      return;
    }
    onApprove(batchItemDecisions ? { batchItemDecisions } : undefined);
  }

  function handleApproveWithOption(
    opt: ApprovalGrantOption,
    scope: TrustScopeWire,
    ttlId: "30m" | "24h" | "always",
  ): void {
    const effectiveScope: TrustScopeWire = opt.exactCommandFallback === true ? "session" : scope;
    const ttl = TRUST_TTL_PRESETS.find((t) => t.id === ttlId)?.ttlMs;
    const scopeOwnerId =
      effectiveScope === "bot"
        ? (scopeContext?.botId ?? "bot")
        : effectiveScope === "workspace"
          ? (scopeContext?.workspaceRoot ?? "workspace")
          : effectiveScope === "global"
            ? "global"
            : (scopeContext?.sessionId ?? approval.runId);
    const targets = opt.targets && opt.targets.length > 0 ? opt.targets : [opt.target];
    const builtGrants: TrustGrantApprovalPayloadWire[] = targets.map((target) => ({
      scope: effectiveScope,
      scopeOwnerId,
      ...(effectiveScope === "workspace" && scopeContext?.workspaceRoot
        ? { workspaceRoot: scopeContext.workspaceRoot }
        : {}),
      target,
      ...(opt.effectCeiling !== undefined ? { effectCeiling: opt.effectCeiling } : {}),
      ...(opt.mcpTrustMode !== undefined ? { mcpTrustMode: opt.mcpTrustMode } : {}),
      ...(ttl !== undefined ? { ttlMs: ttl } : {}),
      reason: `Approved via Cortex: ${opt.label}`,
    }));
    const batchItemDecisions = buildBatchDecisions();
    if (builtGrants.length > 1) {
      onApprove({
        grants: builtGrants,
        ...(batchItemDecisions ? { batchItemDecisions } : {}),
      });
      return;
    }
    onApprove({
      grant: builtGrants[0]!,
      ...(batchItemDecisions ? { batchItemDecisions } : {}),
    });
  }

  function handleRenewExpired(): void {
    const opt = grantOptions[0];
    if (!opt) {
      handlePrimaryApprove();
      return;
    }
    const scope = opt.defaultScope === "workspace" && !hasWorkspace ? "session" : opt.defaultScope;
    handleApproveWithOption(opt, scope, "24h");
  }

  function handleCopyPreview(): void {
    const text = shellCommand || fullArgsText;
    if (!text) return;
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(text).then(() => {
        copied = true;
        setTimeout(() => {
          copied = false;
        }, 1500);
      });
    }
  }
</script>

<div class="cx-approval" data-tone={tone} data-testid="cortex-approval-card">
  <ApprovalCard
    {approval}
    {busy}
    {busyText}
    {error}
    {mask}
    onApprove={() => handlePrimaryApprove()}
    onDeny={(r) => onDeny(r)}
    {onStopTurn}
  >
    {#snippet header()}
      <div class="hd">
        <div class="hd-top">
          <span class="hd-icon" data-tone={tone} aria-hidden="true">
            <Icon name={toolIcon} size="sm" />
          </span>
          <span class="hd-tool" data-testid="approval-tool-name">
            {#if mcpSplit}
              <span class="hd-server">{mcpSplit.server}/</span><span class="hd-bare">{mcpSplit.tool}</span>
            {:else}
              <span class="hd-bare">{approval.toolName}</span>
            {/if}
          </span>
          <span class="hd-badges">
            <span data-testid="approval-effect-badge"><Badge tone={badgeTone}>{effectLabel}</Badge></span>
            {#if approval.subAgent}
              <span class="sub-chip" data-testid="approval-sub-agent">
                <span>From {approval.subAgent}</span>
                {#if onInspectSubAgent}
                  <button
                    type="button"
                    class="sub-link"
                    data-testid="approval-subagent-drill"
                    onclick={() => onInspectSubAgent(approval.subAgent!)}
                  >
                    Inspect
                  </button>
                {/if}
              </span>
            {/if}
          </span>
        </div>
        {#if approval.pauseReasonKind !== "grant-expired"}
          <p class="hd-callout" data-testid="approval-reason-callout">{callout}</p>
        {/if}

        {#if approval.pauseReasonKind === "mcp-annotations-changed"}
          <div class="prov prov-danger" role="status" data-testid="approval-rug-pull-badge">
            <Icon name="alert" size="sm" />
            <span>Tool annotations changed — broad trust rules are disabled for this call.</span>
          </div>
        {/if}

        {#if approval.pauseReasonKind === "grant-expired"}
          <div class="prov prov-warn" role="status" data-testid="approval-expired-badge">
            <Icon name="clock" size="sm" />
            <span>
              {#if approval.reason && approval.reason.trim().length > 0}
                {approval.reason.trim()}{#if approval.callsUsed !== undefined && approval.maxCalls !== undefined && !approval.reason.includes(`${approval.callsUsed}/${approval.maxCalls}`)} ({approval.callsUsed}/{approval.maxCalls} calls){/if}
              {:else}
                Grant expired{#if approval.callsUsed !== undefined && approval.maxCalls !== undefined} ({approval.callsUsed}/{approval.maxCalls} calls){/if} — renew or approve once.
              {/if}
            </span>
            {#if hasSplitMenu}
              <button
                type="button"
                class="prov-renew"
                data-testid="approval-renew-grant"
                onclick={handleRenewExpired}
              >
                Renew 24h
              </button>
            {/if}
          </div>
        {/if}

        {#if approval.matchedGrantSummary}
          <div class="prov prov-calm" data-testid="approval-matched-grant">
            <Icon name="shield" size="sm" />
            <span>{approval.matchedGrantSummary}</span>
          </div>
        {/if}

        {#if approval.judgeRationale}
          <div class="prov prov-calm" data-testid="approval-judge-rationale">
            <Icon name="info" size="sm" />
            <span>Judge escalated: {approval.judgeRationale}</span>
          </div>
        {/if}
      </div>
    {/snippet}

    {#snippet parameters()}
      {#if isBatch}
        <ApprovalBatchList
          items={batchItems}
          overrides={batchOverrides}
          onToggle={(gateId, checked) => {
            batchOverrides = { ...batchOverrides, [gateId]: checked };
          }}
        />
      {/if}

      {#if shellCommand || argRows.length > 0}
        <div class="args-box" data-testid="approval-args-preview">
          <div class="args-bar">
            <button
              type="button"
              class="args-toggle"
              aria-expanded={argsExpanded}
              onclick={() => (argsExpanded = !argsExpanded)}
            >
              <span class="chev" class:open={argsExpanded}><Icon name="chevron" size="sm" /></span>
              <span>{shellCommand ? "Command" : `Arguments (${argRows.length})`}</span>
            </button>
            <button
              type="button"
              class="args-copy"
              data-testid="approval-copy-args"
              onclick={handleCopyPreview}
            >
              <Icon name={copied ? "check" : "copy"} size="sm" />
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          </div>
          {#if shellCommand}
            <pre class="cmd-pre" data-testid="approval-shell-preview"><code>$ {shellCommand}</code></pre>
          {:else if argsExpanded}
            <pre class="json-pre" data-testid="approval-full-args"><code>{fullArgsText}</code></pre>
          {:else}
            <dl class="arg-rows">
              {#each argRows.slice(0, 4) as row (row.key)}
                <div class="arg-row">
                  <dt>{row.key}</dt>
                  <dd>{row.value}</dd>
                </div>
              {/each}
              {#if argRows.length > 4}
                <div class="arg-more">+{argRows.length - 4} more fields</div>
              {/if}
            </dl>
          {/if}
        </div>
      {/if}
    {/snippet}

    {#snippet actions()}
      <ApprovalSplitActions
        primaryLabel={primaryApproveLabel}
        {hasSplitMenu}
        {outsideWorkspaceApproveOnce}
        {grantOptions}
        {hasWorkspace}
        {hasBot}
        onApproveOnce={handlePrimaryApprove}
        onApproveWithOption={handleApproveWithOption}
        {onDeny}
        {onStopTurn}
      />
    {/snippet}
  </ApprovalCard>
</div>

<style>
  .cx-approval {
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    border: 1px solid var(--cortex-line);
    padding: 12px 14px 12px 12px;
    min-width: 0;
  }
  .cx-approval[data-tone="calm"] {
    --ra-card-rail-calm: var(--cortex-accent);
  }
  .cx-approval[data-tone="warn"] {
    --ra-card-rail-warn: var(--cortex-warn);
    border-color: color-mix(in srgb, var(--cortex-warn) 34%, var(--cortex-line));
  }
  .cx-approval[data-tone="danger"] {
    --ra-card-rail-danger: var(--cortex-bad);
    border-color: color-mix(in srgb, var(--cortex-bad) 45%, var(--cortex-line));
  }
  .cx-approval :global(.card) {
    max-width: none;
    padding-left: 14px;
    gap: 10px;
  }
  .cx-approval :global(.what) {
    display: none;
  }
  .hd {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .hd-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .hd-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    flex-shrink: 0;
  }
  .hd-icon[data-tone="warn"] {
    color: var(--cortex-warn);
  }
  .hd-icon[data-tone="danger"] {
    color: var(--cortex-bad);
  }
  .hd-tool {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
    min-width: 0;
    overflow-wrap: anywhere;
    line-height: 1.35;
  }
  .hd-server {
    font-weight: 400;
    color: var(--cortex-text-3);
  }
  .hd-badges {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }
  .sub-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
  .sub-link {
    border: none;
    background: none;
    padding: 0;
    color: var(--cortex-accent);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    cursor: pointer;
    text-decoration: underline;
  }
  .hd-callout {
    margin: 0;
    font-size: var(--cortex-t-sm);
    color: var(--cortex-text-2);
    line-height: 1.45;
  }
  .prov {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 6px 9px;
    border-radius: var(--cortex-r-ctl);
    font-size: var(--cortex-t-xs);
    line-height: 1.4;
  }
  .prov-danger {
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
  }
  .prov-warn {
    background: color-mix(in srgb, var(--cortex-warn) 12%, transparent);
    color: var(--cortex-warn);
  }
  .prov-calm {
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
  }
  .prov-renew {
    margin-left: auto;
    padding: 2px 8px;
    border-radius: var(--cortex-r-chip);
    border: 1px solid currentColor;
    background: transparent;
    color: inherit;
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    cursor: pointer;
  }
  .args-box {
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    overflow: hidden;
    min-width: 0;
  }
  .args-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 5px 9px;
    border-bottom: 1px solid var(--cortex-line);
  }
  .args-toggle,
  .args-copy {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border: none;
    background: transparent;
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-xs);
    cursor: pointer;
    padding: 2px 4px;
  }
  .args-copy:hover,
  .args-toggle:hover {
    color: var(--cortex-text);
  }
  .chev {
    display: inline-flex;
    transition: transform 140ms ease;
  }
  .chev.open {
    transform: rotate(90deg);
  }
  .cmd-pre,
  .json-pre {
    margin: 0;
    padding: 8px 10px;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    line-height: 1.45;
    color: var(--cortex-text);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 220px;
    overflow: auto;
  }
  .arg-rows {
    margin: 0;
    padding: 6px 10px;
    display: grid;
    gap: 4px;
  }
  .arg-row {
    display: grid;
    grid-template-columns: minmax(72px, auto) minmax(0, 1fr);
    gap: 10px;
    font-size: var(--cortex-t-xs);
  }
  .arg-row dt {
    font-family: var(--cortex-font-data);
    color: var(--cortex-text-3);
  }
  .arg-row dd {
    margin: 0;
    font-family: var(--cortex-font-data);
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }
  .arg-more {
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
</style>
