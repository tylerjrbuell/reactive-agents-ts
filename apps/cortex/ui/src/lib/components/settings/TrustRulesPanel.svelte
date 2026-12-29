<script lang="ts">
  /**
   * Settings > Trust Rules management panel (Item 341 Wave B).
   *
   * Searchable, filterable list of scoped TrustGrants grouped by scope
   * (`Session`, `Bot`, `Workspace`, `Global`), with live call/cost/TTL usage
   * meters, `workspaceRoot` badges, 1-click Revoke/Renew, "Suggested from recent
   * runs" quick-add, and an inline Add rule form backed by `/api/trust/*`.
   */
  import { onMount, untrack } from "svelte";
  import {
    TRUST_SCOPE_OPTIONS,
    TRUST_TTL_PRESETS,
    type TrustEffectCeilingWire,
    type TrustScopeWire,
  } from "@reactive-agents/ui-core";
  import {
    createTrustGrant,
    fetchTrustGrants,
    filterTrustGrants,
    formatGrantTtl,
    formatGrantUsage,
    grantStatusOf,
    groupGrantsByScope,
    revokeTrustGrant,
    type TrustGrantWire,
    type TrustSuggestionWire,
  } from "$lib/trust-rules.js";
  import {
    partitionWorkspaceTrustGrants,
    withoutGrant,
    workspaceTrustPersistenceLabel,
  } from "$lib/workspace-trust.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import { toast } from "$lib/stores/toast-store.js";

  interface Props {
    /** Optional pre-seeded grants (used in SSR tests and Playwright fixture harness). */
    initialGrants?: readonly TrustGrantWire[];
    /** Optional pre-seeded suggestions. */
    initialSuggestions?: readonly TrustSuggestionWire[];
    /** Skip initial network load when pre-seeded in tests. */
    skipLoad?: boolean;
  }

  const { initialGrants, initialSuggestions, skipLoad = false }: Props = $props();

  let grants = $state<readonly TrustGrantWire[]>(untrack(() => initialGrants ?? []));
  let suggestions = $state<readonly TrustSuggestionWire[]>(untrack(() => initialSuggestions ?? []));
  let loading = $state(untrack(() => !skipLoad && initialGrants === undefined));
  let loadError = $state<string | null>(null);
  let search = $state("");
  let scopeFilter = $state<TrustScopeWire | "all">("all");
  let showInactive = $state(false);
  let busyId = $state<string | null>(null);

  // Add-rule inline drawer state
  let adding = $state(false);
  let draftScope = $state<TrustScopeWire>("global");
  let draftTarget = $state("");
  let draftWorkspace = $state("");
  let draftTtl = $state<"30m" | "24h" | "always">("24h");
  let draftCeiling = $state<TrustEffectCeilingWire>("read");
  let addError = $state<string | null>(null);
  let addBusy = $state(false);

  const SCOPE_FILTER_OPTIONS = [
    { value: "all", label: "All scopes" },
    ...TRUST_SCOPE_OPTIONS,
  ];
  const TTL_SELECT_OPTIONS = TRUST_TTL_PRESETS.map((p) => ({ value: p.id, label: p.label }));
  const CEILING_OPTIONS = [
    { value: "read", label: "Read only" },
    { value: "write", label: "Read & write" },
  ];

  const partitioned = $derived(partitionWorkspaceTrustGrants(grants));
  const trustedWorkspaces = $derived(
    filterTrustGrants(partitioned.workspaces, { search, showInactive }),
  );
  const visibleGrants = $derived(
    filterTrustGrants(partitioned.rules, { search, scope: scopeFilter, showInactive }),
  );
  const grouped = $derived(groupGrantsByScope(visibleGrants));

  async function refresh(): Promise<void> {
    loading = true;
    loadError = null;
    const res = await fetchTrustGrants({ includeExpired: true, includeRevoked: true });
    loading = false;
    if (!res.ok) {
      loadError = res.error;
      return;
    }
    grants = res.grants;
    suggestions = res.suggestions;
  }

  onMount(() => {
    if (!skipLoad) void refresh();
    const onResourceChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ resource?: string }>).detail;
      if (detail?.resource === "trust") void refresh();
    };
    window.addEventListener("cortex:resource-changed", onResourceChanged);
    return () => window.removeEventListener("cortex:resource-changed", onResourceChanged);
  });

  async function handleRevoke(grant: TrustGrantWire): Promise<void> {
    busyId = grant.id;
    const res = await revokeTrustGrant(grant.id, "Revoked in Settings");
    busyId = null;
    if (!res.ok) {
      toast.error("Could not revoke rule", res.error);
      return;
    }
    toast.success("Trust rule revoked");
    // Update at once; the refetch below reconciles (revoked rows return under "Show expired & revoked").
    grants = withoutGrant(grants, grant.id);
    if (!skipLoad) await refresh();
  }

  async function handleRenew(grant: TrustGrantWire): Promise<void> {
    busyId = grant.id;
    const res = await createTrustGrant({
      scope: grant.scope,
      scopeOwnerId: grant.scopeOwnerId,
      ...(grant.workspaceRoot ? { workspaceRoot: grant.workspaceRoot } : {}),
      target: grant.target,
      ...(grant.effectCeiling ? { effectCeiling: grant.effectCeiling } : {}),
      ...(grant.annotationsHash ? { annotationsHash: grant.annotationsHash } : {}),
      ...(grant.mcpTrustMode ? { mcpTrustMode: grant.mcpTrustMode } : {}),
      ttlMs: 24 * 60 * 60_000,
      reason: "Renewed in Settings",
    });
    busyId = null;
    if (!res.ok) {
      toast.error("Could not renew rule", res.error);
      return;
    }
    toast.success("Trust rule renewed for 24h");
    if (!skipLoad) await refresh();
  }

  async function handleAddSuggestion(s: TrustSuggestionWire): Promise<void> {
    busyId = s.target;
    const res = await createTrustGrant({
      scope: "global",
      scopeOwnerId: "global",
      target: s.target,
      ...(s.effectCeiling ? { effectCeiling: s.effectCeiling } : {}),
      ttlMs: 24 * 60 * 60_000,
      reason: s.reason,
    });
    busyId = null;
    if (!res.ok) {
      toast.error("Could not add suggested rule", res.error);
      return;
    }
    toast.success(`Added rule for ${s.target}`);
    if (!skipLoad) await refresh();
  }

  async function handleAddRule(e: Event): Promise<void> {
    e.preventDefault();
    addError = null;
    const target = draftTarget.trim();
    if (!target) {
      addError = "Enter a target pattern (e.g. mcp:docs:*, shell:bun test, path:file-write:src/**).";
      return;
    }
    if (draftScope === "workspace" && !draftWorkspace.trim()) {
      addError = "Workspace-scoped rules require a workspace root path.";
      return;
    }
    addBusy = true;
    const ttlMs = TRUST_TTL_PRESETS.find((t) => t.id === draftTtl)?.ttlMs;
    const res = await createTrustGrant({
      scope: draftScope,
      scopeOwnerId: draftScope === "workspace" ? draftWorkspace.trim() : draftScope,
      ...(draftWorkspace.trim() ? { workspaceRoot: draftWorkspace.trim() } : {}),
      target,
      effectCeiling: draftCeiling,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      reason: "Added in Settings",
    });
    addBusy = false;
    if (!res.ok) {
      addError = res.error;
      return;
    }
    draftTarget = "";
    adding = false;
    toast.success(`Saved trust rule for ${target}`);
    if (!skipLoad) await refresh();
  }

  const statusTone = (status: ReturnType<typeof grantStatusOf>): "ok" | "warn" | "bad" | "neutral" => {
    if (status === "active") return "ok";
    if (status === "expired" || status === "exhausted") return "warn";
    return "neutral";
  };
</script>

<div class="tr-panel" data-testid="trust-rules-panel">
  <div class="tr-toolbar">
    <div class="tr-search">
      <Input id="tr-search" bind:value={search} placeholder="Filter by target, workspace, or reason…" aria-label="Search trust rules" />
    </div>
    <div class="tr-scope">
      <Select
        id="tr-scope-filter"
        value={scopeFilter}
        options={SCOPE_FILTER_OPTIONS}
        onchange={(v) => (scopeFilter = (v as TrustScopeWire | "all") ?? "all")}
      />
    </div>
    <Switch id="tr-show-inactive" label="Show expired & revoked" bind:checked={showInactive} />
    <Button size="sm" variant="primary" icon="plus" onclick={() => (adding = !adding)} data-testid="trust-add-rule-toggle">
      {adding ? "Close" : "Add rule"}
    </Button>
  </div>

  {#if adding}
    <form class="tr-add" onsubmit={handleAddRule} data-testid="trust-add-form">
      <div class="tr-add-grid">
        <div class="tr-field">
          <label for="tr-target">Target pattern</label>
          <Input id="tr-target" bind:value={draftTarget} mono placeholder="mcp:docs:* or shell:bun test" />
        </div>
        <div class="tr-field">
          <label for="tr-scope">Scope</label>
          <Select
            id="tr-scope"
            value={draftScope}
            options={TRUST_SCOPE_OPTIONS}
            onchange={(v) => (draftScope = (v as TrustScopeWire) ?? "global")}
          />
        </div>
        <div class="tr-field">
          <label for="tr-ttl">Duration</label>
          <Select
            id="tr-ttl"
            value={draftTtl}
            options={TTL_SELECT_OPTIONS}
            onchange={(v) => (draftTtl = (v as "30m" | "24h" | "always") ?? "24h")}
          />
        </div>
        <div class="tr-field">
          <label for="tr-ceiling">Effect ceiling</label>
          <Select
            id="tr-ceiling"
            value={draftCeiling}
            options={CEILING_OPTIONS}
            onchange={(v) => (draftCeiling = (v as TrustEffectCeilingWire) ?? "read")}
          />
        </div>
      </div>
      {#if draftScope === "workspace"}
        <div class="tr-field">
          <label for="tr-ws">Workspace root</label>
          <Input id="tr-ws" bind:value={draftWorkspace} mono placeholder="/path/to/repo" />
        </div>
      {/if}
      {#if addError}
        <p class="tr-err" role="alert">{addError}</p>
      {/if}
      <div class="tr-add-actions">
        <Button type="submit" size="sm" variant="primary" disabled={addBusy}>
          {addBusy ? "Saving…" : "Save rule"}
        </Button>
      </div>
    </form>
  {/if}

  {#if loadError}
    <p class="tr-err" role="alert">{loadError}</p>
  {:else if loading}
    <p class="tr-empty">Loading trust rules…</p>
  {:else}
    {#if trustedWorkspaces.length > 0}
      <section class="tr-group" data-testid="trusted-workspaces-section">
        <h4 class="tr-group-head">
          <span>Trusted Workspaces</span>
          <span class="tr-group-count">{trustedWorkspaces.length}</span>
        </h4>
        <ul class="tr-list">
          {#each trustedWorkspaces as ws (ws.id)}
            {@const st = grantStatusOf(ws)}
            <li class="tr-row" data-testid="trusted-workspace-row-{ws.id}">
              <div class="tr-row-main">
                <div class="tr-row-top">
                  <span class="tr-ws-badge">
                    <Icon name="folder" size="sm" />
                    <span class="tr-target">{ws.workspaceRoot ?? ws.scopeOwnerId}</span>
                  </span>
                  {#if ws.ephemeral === true || ws.scope === "session"}
                    <span class="tr-badge-wrap" data-testid="session-only-badge-{ws.id}">
                      <Badge tone="warn">{workspaceTrustPersistenceLabel(ws)}</Badge>
                    </span>
                  {:else}
                    <Badge tone={statusTone(st)}>{workspaceTrustPersistenceLabel(ws)}</Badge>
                  {/if}
                  {#if st !== "active"}
                    <Badge tone={statusTone(st)}>{st}</Badge>
                  {/if}
                </div>
                {#if ws.ephemeral === true || ws.scope === "session"}
                  <div class="tr-row-meta">
                    <span class="tr-reason">Held in memory only; forgotten when Cortex restarts.</span>
                  </div>
                {:else if ws.reason}
                  <div class="tr-row-meta">
                    <span class="tr-reason">{ws.reason}</span>
                  </div>
                {/if}
              </div>
              <div class="tr-row-actions">
                {#if st === "active"}
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="trash"
                    disabled={busyId === ws.id}
                    onclick={() => void handleRevoke(ws)}
                    data-testid="workspace-trust-revoke-{ws.id}"
                  >
                    Revoke
                  </Button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if grouped.length === 0 && trustedWorkspaces.length === 0}
      <p class="tr-empty" data-testid="trust-rules-empty">
        No matching trust rules. Remembered approvals from chat or desk runs appear here.
      </p>
    {:else if grouped.length > 0}
      <div class="tr-groups">
        {#each grouped as group (group.scope)}
          <section class="tr-group" data-testid="trust-group-{group.scope}">
            <h4 class="tr-group-head">
              <span>{group.label}</span>
              <span class="tr-group-count">{group.grants.length}</span>
            </h4>
            <ul class="tr-list">
              {#each group.grants as grant (grant.id)}
                {@const st = grantStatusOf(grant)}
                <li class="tr-row" data-testid="trust-grant-row-{grant.id}">
                  <div class="tr-row-main">
                    <div class="tr-row-top">
                      <span class="tr-target">{grant.target}</span>
                      <Badge tone={statusTone(st)}>{st}</Badge>
                      {#if grant.effectCeiling}
                        <Badge tone="neutral">{grant.effectCeiling}</Badge>
                      {/if}
                      {#if grant.workspaceRoot}
                        <span class="tr-ws-badge" data-testid="trust-workspace-badge">
                          <Icon name="folder" size="sm" />
                          <span>{grant.workspaceRoot}</span>
                        </span>
                      {/if}
                    </div>
                    <div class="tr-row-meta">
                      <span class="tr-meter" data-testid="trust-usage-meter">{formatGrantUsage(grant)}</span>
                      <span aria-hidden="true">·</span>
                      <span class="tr-meter">{formatGrantTtl(grant.expiresAt)}</span>
                      {#if grant.reason}
                        <span aria-hidden="true">·</span>
                        <span class="tr-reason">{grant.reason}</span>
                      {/if}
                    </div>
                  </div>
                  <div class="tr-row-actions">
                    {#if st !== "active"}
                      <Button
                        size="sm"
                        variant="default"
                        disabled={busyId === grant.id}
                        onclick={() => void handleRenew(grant)}
                        data-testid="trust-renew-{grant.id}"
                      >
                        Renew
                      </Button>
                    {:else}
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="trash"
                        disabled={busyId === grant.id}
                        onclick={() => void handleRevoke(grant)}
                        data-testid="trust-revoke-{grant.id}"
                      >
                        Revoke
                      </Button>
                    {/if}
                  </div>
                </li>
              {/each}
            </ul>
          </section>
        {/each}
      </div>
    {/if}
  {/if}

  {#if suggestions.length > 0}
    <section class="tr-suggest" data-testid="trust-suggestions">
      <h4 class="tr-group-head">Suggested from recent runs</h4>
      <ul class="tr-suggest-list">
        {#each suggestions as s (s.target)}
          <li class="tr-suggest-row">
            <div class="tr-suggest-info">
              <span class="tr-target">{s.target}</span>
              <span class="tr-reason">{s.reason}</span>
            </div>
            <Button
              size="sm"
              variant="default"
              icon="plus"
              disabled={busyId === s.target}
              onclick={() => void handleAddSuggestion(s)}
              data-testid="trust-suggest-add-{s.target}"
            >
              Trust (24h)
            </Button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</div>

<style>
  .tr-panel {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }
  .tr-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .tr-search {
    flex: 1 1 220px;
    min-width: 0;
  }
  .tr-scope {
    min-width: 150px;
  }
  .tr-add {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-2);
  }
  .tr-add-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 10px;
  }
  .tr-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .tr-field label {
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
  .tr-add-actions {
    display: flex;
    justify-content: flex-end;
  }
  .tr-err {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-bad);
  }
  .tr-empty {
    margin: 0;
    font-size: var(--cortex-t-sm);
    color: var(--cortex-text-3);
  }
  .tr-groups {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .tr-group-head {
    margin: 0 0 6px;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text-2);
  }
  .tr-group-count {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .tr-list,
  .tr-suggest-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tr-row,
  .tr-suggest-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 11px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    min-width: 0;
  }
  .tr-row-main,
  .tr-suggest-info {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    flex: 1 1 240px;
  }
  .tr-row-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .tr-target {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }
  .tr-badge-wrap {
    display: inline-flex;
    flex-shrink: 0;
  }
  .tr-ws-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 7px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    max-width: 260px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tr-row-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
  .tr-meter {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
  }
  .tr-reason {
    color: var(--cortex-text-3);
    font-size: var(--cortex-t-xs);
  }
  .tr-row-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .tr-suggest {
    padding-top: 8px;
    border-top: 1px solid var(--cortex-line);
  }
</style>
