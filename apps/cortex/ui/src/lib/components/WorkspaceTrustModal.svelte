<script lang="ts">
  /**
   * Calm one-time `"Trust this workspace?"` modal (Item 355).
   *
   * Shown when selecting an untrusted workspace root in Cortex. Displays the
   * canonicalized path, any project-local `.rax/mcp.json` servers that will be
   * enabled, and — when the folder resolves to `$HOME` — a clear amber notice
   * explaining that acceptance lasts for this session only.
   *
   * Keyboard: `Enter` confirms (`Yes, trust this workspace`), `Escape` cancels
   * (`No, keep read-only`).
   */
  import { portal } from "$lib/actions/portal.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    HOME_FOLDER_TRUST_NOTICE,
    copyTextToClipboard,
    type WorkspaceTrustCheckWire,
  } from "$lib/workspace-trust.js";

  interface Props {
    /** Checked trust status for the candidate workspace root. */
    status: WorkspaceTrustCheckWire;
    /** True while the trust grant request is in flight. */
    busy?: boolean;
    /** Optional error message if granting trust failed. */
    error?: string | null;
    /** Called when the user confirms `"Yes, trust this workspace"`. */
    onAccept: () => void;
    /** Called when the user cancels / keeps read-only. */
    onDecline: () => void;
  }

  const { status, busy = false, error = null, onAccept, onDecline }: Props = $props();
  const body = typeof document === "undefined" ? undefined : document.body;
  const homeNotice = $derived(status.notice ?? (status.isHomeDirectory ? HOME_FOLDER_TRUST_NOTICE : undefined));

  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;

  async function copyParseError() {
    const text = status.projectMcpParseError;
    if (!text) return;
    const ok = await copyTextToClipboard(
      text,
      typeof navigator === "undefined" ? undefined : navigator.clipboard,
    );
    if (!ok) return;
    copied = true;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied = false), 1500);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      if (!busy) onDecline();
    } else if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const target = e.target as HTMLElement | null;
      if (target && target.tagName === "BUTTON" && target.dataset.testid === "workspace-trust-decline") {
        return;
      }
      e.preventDefault();
      if (!busy) onAccept();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div
  use:portal={body}
  class="wt-backdrop"
  role="dialog"
  aria-modal="true"
  aria-labelledby="workspace-trust-title"
  data-testid="workspace-trust-modal"
>
  <button
    type="button"
    class="wt-scrim"
    onclick={() => !busy && onDecline()}
    aria-label="Cancel workspace trust"
  ></button>

  <div class="wt-card">
    <div class="wt-head">
      <div class="wt-icon" aria-hidden="true">
        <Icon name="folder" size="md" />
      </div>
      <div class="wt-titles">
        <h3 id="workspace-trust-title" class="wt-title">Trust this workspace?</h3>
        <p class="wt-subtitle">
          Agents working in a trusted folder can read and edit files, run workspace shell commands, and load project configuration.
        </p>
      </div>
    </div>

    <div class="wt-path-box" data-testid="workspace-trust-path">
      <span class="wt-path-label">Workspace root</span>
      <code class="wt-path-value">{status.canonicalPath}</code>
    </div>

    {#if status.isHomeDirectory && homeNotice}
      <div class="wt-home-guard" role="note" data-testid="workspace-trust-home-notice">
        <div class="wt-home-head">
          <Icon name="alert" size="sm" />
          <Badge tone="warn">Session only</Badge>
        </div>
        <p class="wt-home-copy">{homeNotice}</p>
      </div>
    {/if}

    {#if status.hasProjectMcp || status.projectMcpServers.length > 0}
      <div class="wt-mcp-box" data-testid="workspace-trust-mcp-list">
        <div class="wt-mcp-head">
          <span>Project-local <code>.rax/mcp.json</code> servers</span>
          {#if status.projectMcpServers.length > 0}
            <Badge tone="neutral">{status.projectMcpServers.length}</Badge>
          {:else}
            <Badge tone="warn">Detected</Badge>
          {/if}
        </div>
        {#if status.projectMcpParseError}
          <div class="wt-mcp-parse" data-testid="workspace-trust-mcp-parse-error">
            <span class="wt-mcp-parse-text" use:tooltip={status.projectMcpParseError}>{status.projectMcpParseError}</span>
            <button
              type="button"
              class="wt-mcp-copy"
              aria-label="Copy .rax/mcp.json parse error"
              data-testid="workspace-trust-mcp-parse-error-copy"
              onclick={copyParseError}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        {/if}
        {#if status.projectMcpServers.length > 0}
          <ul class="wt-mcp-list">
            {#each status.projectMcpServers as srv (srv.name)}
              <li class="wt-mcp-row">
                <span class="wt-mcp-name">{srv.name}</span>
                <code class="wt-mcp-cmd">{[srv.command, ...srv.args].join(" ")}</code>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="wt-mcp-fallback" data-testid="workspace-trust-mcp-fallback">
            A project-local <code>.rax/mcp.json</code> file was detected in this workspace, though individual server entries could not be listed. Trusting this workspace allows Cortex to load project MCP configuration.
          </p>
        {/if}
      </div>
    {/if}

    {#if error}
      <p class="wt-error" role="alert">{error}</p>
    {/if}

    <div class="wt-actions">
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        onclick={onDecline}
        data-testid="workspace-trust-decline"
      >
        No, keep read-only
      </Button>
      <Button
        size="sm"
        variant="primary"
        disabled={busy}
        onclick={onAccept}
        data-testid="workspace-trust-accept"
      >
        {busy ? "Trusting…" : "Yes, trust this workspace"}
      </Button>
    </div>
  </div>
</div>

<style>
  .wt-backdrop {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: color-mix(in srgb, var(--cortex-canvas, #0b0d12) 72%, transparent);
    backdrop-filter: blur(4px);
  }
  .wt-scrim {
    position: absolute;
    inset: 0;
    border: 0;
    background: transparent;
    cursor: default;
  }
  .wt-card {
    position: relative;
    z-index: 1;
    width: 100%;
    max-width: 480px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 20px;
    border-radius: var(--cortex-r-panel, 12px);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    box-shadow: 0 20px 48px rgba(0, 0, 0, 0.36);
  }
  .wt-head {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }
  .wt-icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border-radius: var(--cortex-r-ctl, 8px);
    background: var(--cortex-surface-2);
    border: 1px solid var(--cortex-line);
    color: var(--cortex-accent);
  }
  .wt-titles {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .wt-title {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    color: var(--cortex-text);
  }
  .wt-subtitle {
    margin: 0;
    font-size: var(--cortex-t-xs, 12px);
    line-height: 1.45;
    color: var(--cortex-text-2);
  }
  .wt-path-box {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border-radius: var(--cortex-r-ctl, 8px);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    min-width: 0;
  }
  .wt-path-label {
    font-size: 11px;
    color: var(--cortex-text-3);
  }
  .wt-path-value {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs, 12px);
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }
  .wt-home-guard {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border-radius: var(--cortex-r-ctl, 8px);
    border: 1px solid color-mix(in srgb, var(--cortex-warn) 38%, transparent);
    background: var(--cortex-warn-tint);
    color: var(--cortex-text);
  }
  .wt-home-head {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--cortex-warn);
  }
  .wt-home-copy {
    margin: 0;
    font-size: var(--cortex-t-xs, 12px);
    line-height: 1.45;
    color: var(--cortex-text);
  }
  .wt-mcp-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-radius: var(--cortex-r-ctl, 8px);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
  }
  .wt-mcp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: var(--cortex-t-xs, 12px);
    font-weight: 500;
    color: var(--cortex-text-2);
  }
  .wt-mcp-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .wt-mcp-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .wt-mcp-name {
    font-size: var(--cortex-t-xs, 12px);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .wt-mcp-cmd {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-3);
    overflow-wrap: anywhere;
  }
  .wt-mcp-fallback {
    margin: 0;
    font-size: var(--cortex-t-xs, 12px);
    line-height: 1.45;
    color: var(--cortex-text-2);
  }
  .wt-mcp-parse {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding: 4px 4px 4px 8px;
    border-radius: var(--cortex-r-ctl, 8px);
    border: 1px solid color-mix(in srgb, var(--cortex-bad) 38%, transparent);
    background: var(--cortex-surface-1);
  }
  .wt-mcp-parse-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-bad);
  }
  .wt-mcp-copy {
    flex: none;
    padding: 2px 8px;
    border-radius: var(--cortex-r-ctl, 8px);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    font-size: 11px;
    cursor: pointer;
  }
  .wt-mcp-copy:hover {
    color: var(--cortex-text);
  }
  .wt-error {
    margin: 0;
    font-size: var(--cortex-t-xs, 12px);
    color: var(--cortex-bad);
  }
  .wt-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding-top: 2px;
  }
</style>
