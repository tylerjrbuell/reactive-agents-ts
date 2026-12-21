<script lang="ts">
  /**
   * Collapsible Network Egress Policy chip editor for `BotSettingsPanel` -> Permissions.
   * Mirrors `@reactive-agents/runtime` `NetworkEgressPolicyOptions` with fail-closed defaults.
   */
  import type { AutonomicEntry } from "$lib/autonomics.js";
  import { addEgressHostChip, formatEgressSummary } from "$lib/bot-policy.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";

  interface Props {
    entry: AutonomicEntry;
    onnotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let { entry, onnotice }: Props = $props();

  let open = $state(false);
  let blockOutbound = $state(false);
  let allowPrivate = $state(false);
  let allowedHosts = $state<readonly string[]>([]);
  let deniedHosts = $state<readonly string[]>([]);
  let allowInput = $state("");
  let denyInput = $state("");
  let errorMsg = $state("");
  let saving = $state(false);

  const summary = $derived(formatEgressSummary(entry.egress));

  function toggle(): void {
    const next = !open;
    open = next;
    if (next) {
      blockOutbound = entry.egress?.allowOutbound === false;
      allowPrivate = entry.egress?.allowPrivate === true;
      allowedHosts = [...(entry.egress?.allowedHosts ?? [])];
      deniedHosts = [...(entry.egress?.deniedHosts ?? [])];
      allowInput = "";
      denyInput = "";
      errorMsg = "";
    }
  }

  function addAllow(): void {
    if (!allowInput.trim()) return;
    const res = addEgressHostChip(allowedHosts, allowInput);
    if (!res.ok) {
      errorMsg = res.error;
      return;
    }
    errorMsg = "";
    allowedHosts = res.hosts;
    allowInput = "";
  }

  function addDeny(): void {
    if (!denyInput.trim()) return;
    const res = addEgressHostChip(deniedHosts, denyInput);
    if (!res.ok) {
      errorMsg = res.error;
      return;
    }
    errorMsg = "";
    deniedHosts = res.hosts;
    denyInput = "";
  }

  function removeAllow(host: string): void {
    allowedHosts = allowedHosts.filter((h) => h !== host);
  }

  function removeDeny(host: string): void {
    deniedHosts = deniedHosts.filter((h) => h !== host);
  }

  async function save(): Promise<void> {
    errorMsg = "";
    if (allowInput.trim()) {
      const r = addEgressHostChip(allowedHosts, allowInput);
      if (!r.ok) {
        errorMsg = r.error;
        return;
      }
      allowedHosts = r.hosts;
      allowInput = "";
    }
    if (denyInput.trim()) {
      const r = addEgressHostChip(deniedHosts, denyInput);
      if (!r.ok) {
        errorMsg = r.error;
        return;
      }
      deniedHosts = r.hosts;
      denyInput = "";
    }

    saving = true;
    const isDefault =
      !blockOutbound && !allowPrivate && allowedHosts.length === 0 && deniedHosts.length === 0;
    const res = await autonomicsStore.update(entry.id, {
      egress: isDefault
        ? null
        : {
            allowOutbound: !blockOutbound,
            allowPrivate,
            ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
            ...(deniedHosts.length > 0 ? { deniedHosts } : {}),
          },
    });
    saving = false;
    if (!res.ok) {
      errorMsg = res.error;
      return;
    }
    open = false;
    onnotice?.({ tone: "ok", text: `Updated network egress policy (${formatEgressSummary(res.data.autonomic.egress)}).` });
  }
</script>

<div class="eg-item" data-testid="bs-item-egress">
  <button
    type="button"
    class="eg-row-btn"
    aria-expanded={open}
    onclick={toggle}
    data-testid="bs-row-egress"
  >
    <span class="eg-ico"><Icon name="cloud" size="sm" /></span>
    <span class="eg-label-col">
      <span class="eg-row-title">Network egress</span>
      <span class="eg-row-sub">Fail-closed outbound domain allowlist &amp; denylist</span>
    </span>
    <span class="eg-summary-mono" use:tooltip={summary}>{summary}</span>
    <span class="eg-chev" class:open><Icon name="chevron" size="sm" /></span>
  </button>

  {#if open}
    <div class="eg-drawer" data-testid="bs-drawer-egress">
      {#if errorMsg}
        <p class="eg-err" role="alert">{errorMsg}</p>
      {/if}

      <div class="eg-toggles">
        <div class="eg-toggle-row">
          <div class="eg-toggle-copy">
            <span class="eg-toggle-label">Block all outbound network</span>
            <span class="eg-toggle-sub">Fail-closed: denies every outbound HTTP/network tool call</span>
          </div>
          <Switch
            id="bs-egress-block-{entry.id}"
            label={blockOutbound ? "Blocked" : "Allowed"}
            checked={blockOutbound}
            onchange={(v) => { blockOutbound = v; }}
          />
        </div>

        <div class="eg-toggle-row">
          <div class="eg-toggle-copy">
            <span class="eg-toggle-label">Allow private / loopback hosts</span>
            <span class="eg-toggle-sub">Off by default (SSRF protection blocks 127.0.0.1, RFC1918, link-local)</span>
          </div>
          <Switch
            id="bs-egress-private-{entry.id}"
            label={allowPrivate ? "On" : "Off"}
            checked={allowPrivate}
            disabled={blockOutbound}
            onchange={(v) => { allowPrivate = v; }}
          />
        </div>
      </div>

      <div class="eg-lists">
        <div class="eg-list-box">
          <div class="eg-list-head">
            <span class="eg-list-title">Allowed domains</span>
            <Badge tone="ok" data>{allowedHosts.length}</Badge>
          </div>
          <p class="eg-list-hint">When non-empty, only matching hosts are permitted (exact or *.domain).</p>
          <div class="eg-add-row">
            <Input
              id="bs-egress-allow-input-{entry.id}"
              bind:value={allowInput}
              mono
              disabled={blockOutbound}
              placeholder="api.github.com or *.example.com"
              onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); addAllow(); } }}
              data-testid="bs-egress-allow-input"
            />
            <Button size="sm" variant="ghost" disabled={blockOutbound} onclick={addAllow} data-testid="bs-egress-allow-add">
              Add
            </Button>
          </div>
          {#if allowedHosts.length > 0}
            <ul class="eg-chips" data-testid="bs-egress-allow-chips">
              {#each allowedHosts as host (host)}
                <li class="eg-chip eg-chip-allow">
                  <span class="eg-chip-txt">{host}</span>
                  <button
                    type="button"
                    class="eg-chip-x"
                    aria-label="Remove allowed host {host}"
                    use:tooltip={`Remove ${host}`}
                    onclick={() => removeAllow(host)}
                  >
                    <Icon name="x" size="sm" />
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>

        <div class="eg-list-box">
          <div class="eg-list-head">
            <span class="eg-list-title">Denied domains</span>
            <Badge tone="bad" data>{deniedHosts.length}</Badge>
          </div>
          <p class="eg-list-hint">Checked before the allowlist; always blocked fail-closed.</p>
          <div class="eg-add-row">
            <Input
              id="bs-egress-deny-input-{entry.id}"
              bind:value={denyInput}
              mono
              disabled={blockOutbound}
              placeholder="metadata.google.internal"
              onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); addDeny(); } }}
              data-testid="bs-egress-deny-input"
            />
            <Button size="sm" variant="ghost" disabled={blockOutbound} onclick={addDeny} data-testid="bs-egress-deny-add">
              Add
            </Button>
          </div>
          {#if deniedHosts.length > 0}
            <ul class="eg-chips" data-testid="bs-egress-deny-chips">
              {#each deniedHosts as host (host)}
                <li class="eg-chip eg-chip-deny">
                  <span class="eg-chip-txt">{host}</span>
                  <button
                    type="button"
                    class="eg-chip-x"
                    aria-label="Remove denied host {host}"
                    use:tooltip={`Remove ${host}`}
                    onclick={() => removeDeny(host)}
                  >
                    <Icon name="x" size="sm" />
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      </div>

      <div class="eg-actions">
        <Button size="sm" variant="ghost" onclick={() => { open = false; }}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon="check"
          disabled={saving}
          onclick={() => void save()}
          data-testid="bs-save-egress"
        >
          {saving ? "Saving…" : "Save egress policy"}
        </Button>
      </div>
    </div>
  {/if}
</div>

<style>
  .eg-item { border-bottom: 1px solid var(--cortex-line); }
  .eg-row-btn {
    width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px 16px;
    text-align: left; background: transparent; border: 0; color: inherit;
    font-family: var(--cortex-font-ui); box-sizing: border-box; cursor: pointer;
    transition: background var(--cortex-d-fast) ease;
  }
  .eg-row-btn:hover { background: var(--cortex-surface-2); }
  .eg-ico {
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; flex: none; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); color: var(--cortex-text-2);
  }
  .eg-label-col { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
  .eg-row-title { font-size: var(--cortex-t-sm); font-weight: 500; color: var(--cortex-text); }
  .eg-row-sub { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .eg-summary-mono {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2);
    max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 1;
  }
  .eg-chev {
    display: inline-flex; align-items: center; color: var(--cortex-text-3); flex: none;
    transition: transform var(--cortex-d-fast) var(--cortex-ease-out);
  }
  .eg-chev.open { transform: rotate(90deg); color: var(--cortex-text-2); }
  .eg-drawer {
    display: flex; flex-direction: column; gap: 14px;
    padding: 14px 16px 16px 56px; border-top: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
  }
  .eg-err { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
  .eg-toggles { display: flex; flex-direction: column; gap: 10px; }
  .eg-toggle-row {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 8px 10px; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-1);
  }
  .eg-toggle-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .eg-toggle-label { font-size: var(--cortex-t-xs); font-weight: 500; color: var(--cortex-text); }
  .eg-toggle-sub { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .eg-lists { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .eg-list-box {
    display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1);
    min-width: 0;
  }
  .eg-list-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .eg-list-title { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text); }
  .eg-list-hint { margin: 0; font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); line-height: 1.4; }
  .eg-add-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; align-items: center; }
  .eg-chips { margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 6px; }
  .eg-chip {
    display: inline-flex; align-items: center; gap: 4px; max-width: 100%;
    padding: 2px 6px 2px 8px; border-radius: var(--cortex-r-chip);
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
  }
  .eg-chip-allow { background: var(--cortex-ok-tint); color: var(--cortex-ok); }
  .eg-chip-deny { background: var(--cortex-bad-tint); color: var(--cortex-bad); }
  .eg-chip-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .eg-chip-x {
    display: inline-flex; align-items: center; justify-content: center;
    padding: 2px; border: 0; background: transparent; color: inherit; cursor: pointer;
    border-radius: 3px; opacity: 0.8;
  }
  .eg-chip-x:hover { opacity: 1; background: rgb(255 255 255 / 0.08); }
  .eg-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
  @media (max-width: 720px) {
    .eg-drawer { padding: 12px 14px 14px; }
    .eg-lists { grid-template-columns: 1fr; }
    .eg-summary-mono { max-width: 140px; }
  }
</style>
