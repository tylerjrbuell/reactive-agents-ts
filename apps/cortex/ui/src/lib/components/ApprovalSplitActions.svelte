<script lang="ts">
  /**
   * Clean 3-action footer row for `CortexApprovalCard` (Item 341 Wave B):
   * `Approve once ▾` (context-smart split menu with scope + TTL presets, hidden
   * on destructive/rug-pull), `Deny` (turn continues), `Stop turn` (deny & end
   * turn), plus `Manage trust rules` footer link. Keyboard-friendly (`Enter` /
   * `Esc` / `ArrowUp` / `ArrowDown`).
   */
  import {
    TRUST_SCOPE_OPTIONS,
    TRUST_TTL_PRESETS,
    denyReasonOf,
    type ApprovalGrantOption,
    type TrustScopeWire,
  } from "@reactive-agents/ui-core";
  import { portal } from "$lib/actions/portal.js";
  import {
    formatGrantOptionDetail,
    resolveApprovalGrantScope,
  } from "$lib/approval-split-scope.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    primaryLabel: string;
    hasSplitMenu: boolean;
    outsideWorkspaceApproveOnce?: boolean;
    grantOptions: readonly ApprovalGrantOption[];
    hasWorkspace: boolean;
    hasBot: boolean;
    onApproveOnce: () => void;
    onApproveWithOption: (
      opt: ApprovalGrantOption,
      scope: TrustScopeWire,
      ttlId: "30m" | "24h" | "always",
    ) => void;
    onDeny: (reason?: string) => void;
    onStopTurn?: (() => void) | undefined;
  }

  const {
    primaryLabel,
    hasSplitMenu,
    outsideWorkspaceApproveOnce = false,
    grantOptions,
    hasWorkspace,
    hasBot,
    onApproveOnce,
    onApproveWithOption,
    onDeny,
    onStopTurn,
  }: Props = $props();

  let menuOpen = $state(false);
  let menuIndex = $state(0);
  let selectedTtlId = $state<"30m" | "24h" | "always">("30m");
  let scopeOverride = $state<TrustScopeWire | null>(null);
  let denying = $state(false);
  let denyReason = $state("");
  let splitEl = $state<HTMLDivElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let menuStyle = $state("");
  let menuPlacement = $state<"down" | "up">("down");

  function positionMenu(): void {
    if (!splitEl || typeof window === "undefined") return;
    const rect = splitEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const menuWidth = Math.min(360, vw - 24);
    const estHeight = Math.min(280, menuEl?.offsetHeight || 260);
    const margin = 12;
    // Reserve breathing room above fixed bottom bars (e.g. BottomInputBar) at 720p.
    const bottomSafe = vh - 16;
    const spaceBelow = bottomSafe - rect.bottom - 6;
    const spaceAbove = rect.top - margin - 6;
    const flipUp = spaceBelow < estHeight && spaceAbove > spaceBelow;
    const left = Math.max(margin, Math.min(rect.left, vw - menuWidth - margin));
    const maxHeight = Math.max(120, Math.min(280, Math.floor(flipUp ? spaceAbove : spaceBelow)));
    menuPlacement = flipUp ? "up" : "down";
    menuStyle = flipUp
      ? `left:${Math.round(left)}px;bottom:${Math.round(vh - rect.top + 6)}px;width:${Math.round(menuWidth)}px;max-height:${maxHeight}px;`
      : `left:${Math.round(left)}px;top:${Math.round(rect.bottom + 6)}px;width:${Math.round(menuWidth)}px;max-height:${maxHeight}px;`;
  }

  $effect(() => {
    if (!menuOpen || typeof window === "undefined") return;
    positionMenu();
    const raf = window.requestAnimationFrame(positionMenu);
    const onReflow = () => positionMenu();
    const onDocDown = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (splitEl?.contains(target) || menuEl?.contains(target)) return;
      menuOpen = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") menuOpen = false;
    };
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    window.addEventListener("mousedown", onDocDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
      window.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("keydown", onKey);
    };
  });

  const allOptionsSessionOnly = $derived(
    grantOptions.length > 0 && grantOptions.every((opt) => opt.exactCommandFallback === true),
  );

  const availableScopes = $derived(
    TRUST_SCOPE_OPTIONS.filter((s) => {
      if (allOptionsSessionOnly) return s.value === "session";
      if (s.value === "workspace" && !hasWorkspace) return false;
      if (s.value === "bot" && !hasBot) return false;
      return true;
    }),
  );

  const availableScopeValues = $derived(availableScopes.map((s) => s.value));
  const activeScope = $derived(
    scopeOverride ??
      resolveApprovalGrantScope(
        grantOptions[0] ?? { defaultScope: "session" },
        null,
        availableScopeValues,
      ),
  );

  function pickOption(opt: ApprovalGrantOption): void {
    const scope = resolveApprovalGrantScope(opt, activeScope, availableScopeValues);
    menuOpen = false;
    scopeOverride = null;
    onApproveWithOption(opt, scope, selectedTtlId);
  }

  function handleMenuKeydown(e: KeyboardEvent): void {
    if (!menuOpen) {
      if (e.key === "ArrowDown" && hasSplitMenu) {
        e.preventDefault();
        menuOpen = true;
        menuIndex = 0;
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      menuOpen = false;
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      menuIndex = (menuIndex + 1) % Math.max(1, grantOptions.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      menuIndex = (menuIndex - 1 + Math.max(1, grantOptions.length)) % Math.max(1, grantOptions.length);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const opt = grantOptions[menuIndex];
      if (opt) pickOption(opt);
    }
  }

  function submitDeny(e: Event): void {
    e.preventDefault();
    onDeny(denyReasonOf(denyReason));
  }
</script>

{#if denying}
  <form class="deny-form" data-testid="approval-deny-form" onsubmit={submitDeny}>
    <input
      type="text"
      class="deny-input"
      bind:value={denyReason}
      placeholder="Tell the agent why (optional) — turn continues"
      aria-label="Reason for denying"
      onkeydown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          denying = false;
        }
      }}
    />
    <Button type="submit" size="sm" variant="danger" data-action="deny-confirm">Deny</Button>
    <Button type="button" size="sm" variant="ghost" data-action="back" onclick={() => (denying = false)}>
      Back
    </Button>
  </form>
{:else}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="footer" data-testid="approval-actions" onkeydown={handleMenuKeydown}>
    <div class="act-group">
      <div class="split" bind:this={splitEl}>
        <button
          type="button"
          class="split-main"
          class:only={!hasSplitMenu}
          data-action="approve"
          data-testid="approval-approve-btn"
          onclick={() => {
            menuOpen = false;
            onApproveOnce();
          }}
        >
          <Icon name="check" size="sm" />
          <span>{primaryLabel}</span>
        </button>
        {#if hasSplitMenu}
          <button
            type="button"
            class="split-caret"
            aria-label="More approval options"
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            data-testid="approval-split-toggle"
            onclick={() => {
              menuOpen = !menuOpen;
              menuIndex = 0;
              if (!menuOpen) scopeOverride = null;
            }}
          >
            <Icon name="down" size="sm" />
          </button>
        {/if}

        {#if menuOpen && hasSplitMenu}
          <div
            use:portal={typeof document !== "undefined" ? document.body : undefined}
            bind:this={menuEl}
            class="split-menu"
            style={menuStyle}
            role="menu"
            data-placement={menuPlacement}
            data-testid="approval-split-menu"
          >
            <div class="menu-controls">
              <div class="pill-row" role="group" aria-label="Grant scope">
                {#each availableScopes as s (s.value)}
                  <button
                    type="button"
                    class="pill"
                    class:active={activeScope === s.value}
                    data-testid="scope-pill-{s.value}"
                    onclick={() => (scopeOverride = s.value)}
                  >
                    {s.label}
                  </button>
                {/each}
              </div>
              <div class="pill-row" role="group" aria-label="Grant duration">
                {#each TRUST_TTL_PRESETS as preset (preset.id)}
                  <button
                    type="button"
                    class="pill"
                    class:active={selectedTtlId === preset.id}
                    data-testid="ttl-preset-{preset.id}"
                    onclick={() => (selectedTtlId = preset.id)}
                  >
                    {preset.label}
                  </button>
                {/each}
              </div>
            </div>
            <div class="menu-opts">
              {#each grantOptions as opt, idx (opt.id)}
                {@const effectiveScope = resolveApprovalGrantScope(opt, activeScope, availableScopeValues)}
                <button
                  type="button"
                  role="menuitem"
                  class="menu-opt"
                  class:focused={idx === menuIndex}
                  data-testid="grant-option-{opt.id}"
                  onclick={() => pickOption(opt)}
                >
                  <span class="opt-label">{opt.label}</span>
                  <span class="opt-detail">{formatGrantOptionDetail(opt, effectiveScope, selectedTtlId)}</span>
                </button>
              {/each}
            </div>
          </div>
        {/if}
      </div>

      <Button
        size="sm"
        variant="default"
        data-action="deny"
        data-testid="approval-deny-btn"
        onclick={() => (denying = true)}
      >
        Deny
      </Button>

      {#if onStopTurn}
        <Button
          size="sm"
          variant="danger"
          data-action="stop-turn"
          data-testid="approval-stop-turn-btn"
          onclick={() => onStopTurn()}
        >
          Stop turn
        </Button>
      {/if}

      {#if outsideWorkspaceApproveOnce}
        <span class="outside-note" data-testid="approval-outside-workspace-note">
          Outside workspace — approve once only
        </span>
      {/if}
    </div>

    <a class="manage-link" href="/settings#trust-rules" data-testid="manage-trust-rules-link">
      <Icon name="shield" size="sm" />
      <span>Manage trust rules</span>
    </a>
  </div>
{/if}

<style>
  .footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding-top: 2px;
  }
  .act-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .split {
    position: relative;
    display: inline-flex;
    align-items: stretch;
  }
  .split-main,
  .split-caret {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    border: 1px solid var(--cortex-accent);
    background: var(--cortex-accent);
    color: var(--cortex-on-accent, #ffffff);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    cursor: pointer;
  }
  .split-main {
    padding: 0 10px;
    border-radius: var(--cortex-r-ctl) 0 0 var(--cortex-r-ctl);
  }
  .split-main.only {
    border-radius: var(--cortex-r-ctl);
  }
  .split-caret {
    padding: 0 7px;
    border-left: 1px solid color-mix(in srgb, #ffffff 28%, transparent);
    border-radius: 0 var(--cortex-r-ctl) var(--cortex-r-ctl) 0;
  }
  .split-menu {
    position: fixed;
    z-index: 80;
    width: min(360px, calc(100vw - 24px));
    max-height: 280px;
    overflow-y: auto;
    border: 1px solid var(--cortex-line-strong, var(--cortex-line));
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .menu-controls {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--cortex-line);
  }
  .pill-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .pill {
    padding: 3px 8px;
    border-radius: var(--cortex-r-chip);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-xs);
    cursor: pointer;
  }
  .pill.active {
    border-color: var(--cortex-accent);
    background: color-mix(in srgb, var(--cortex-accent) 16%, transparent);
    color: var(--cortex-text);
    font-weight: 500;
  }
  .menu-opts {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .menu-opt {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    padding: 7px 8px;
    border: none;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: var(--cortex-text);
    text-align: left;
    cursor: pointer;
  }
  .menu-opt:hover,
  .menu-opt.focused {
    background: var(--cortex-surface-2);
  }
  .opt-label {
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }
  .opt-detail {
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
  .deny-form {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .deny-input {
    flex: 1 1 200px;
    height: 30px;
    padding: 0 9px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    font-size: var(--cortex-t-xs);
  }
  .manage-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
    text-decoration: none;
  }
  .manage-link:hover {
    color: var(--cortex-text);
    text-decoration: underline;
  }
  .outside-note {
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
</style>
