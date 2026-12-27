<script lang="ts">
  /**
   * Unified Workspace & Shell card shared across Chat Session Config, Lab Builder,
   * Saved Agents, and Beacon.
   *
   * Under `Auto` / `Answer-for-me`, renders a calm `Active (Classified)` pill (NO unchecked
   * yellow "Custom full host shell override" warning box) and keeps shell runtime options
   * (`sandbox`, `cwd`, `timeout`, `maxOutputChars`, `allowUnsafeCwd`) directly accessible.
   */
  import WorkspaceField from "$lib/components/WorkspaceField.svelte";
  import AdditionalRootsField from "$lib/components/AdditionalRootsField.svelte";
  import ShellCommandsField from "$lib/components/ShellCommandsField.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import {
    defaultShellOptions,
    type AgentConfig,
    type ShellOptions,
  } from "$lib/types/agent-config.js";
  import { shellCheckboxClick, shellCheckboxView, type ShellPresets } from "$lib/shell-from-picks.js";
  import {
    resolveEffectivePolicyView,
    type EffectivePolicyView,
    type PolicySurface,
  } from "$lib/effective-policy.js";

  interface Props {
    config: AgentConfig;
    surface?: PolicySurface;
    view?: EffectivePolicyView;
    shellPresets?: ShellPresets;
    /** Omit workspace & extra-directories fields when rendered in a shell-only sub-card. */
    hideWorkspace?: boolean;
    /** Compact layout for zero-scroll tabbed modals. */
    compact?: boolean;
  }

  let {
    config = $bindable(),
    surface = "chat",
    view: providedView,
    shellPresets = {},
    hideWorkspace = false,
    compact = false,
  }: Props = $props();

  const effectiveView = $derived(
    providedView ??
      resolveEffectivePolicyView({
        surface,
        config,
      }),
  );

  const shellOpts = $derived<ShellOptions>({
    ...defaultShellOptions(),
    ...(config.terminalShellOptions ?? {}),
  });
  const setShell = (patch: Partial<ShellOptions>) => {
    config = { ...config, terminalShellOptions: { ...shellOpts, ...patch } };
  };

  const shellBox = $derived(shellCheckboxView(config.terminalTools, config.tools, shellPresets));
  const isPostureManagedShell = $derived(
    surface !== "desk" &&
      (effectiveView.shell.mode === "classified" || effectiveView.shell.mode === "read-only"),
  );
  const showExplicitShellSwitch = $derived(!isPostureManagedShell && effectiveView.enableTools);

  function toggleExplicitShell(next: boolean): void {
    const terminalTools = next === config.terminalTools ? shellCheckboxClick(config.terminalTools) : next;
    const switchExplicit =
      terminalTools &&
      surface !== "desk" &&
      config.toolPosture !== undefined &&
      config.toolPosture !== "explicit";
    config = switchExplicit
      ? { ...config, terminalTools, toolPosture: "explicit" }
      : { ...config, terminalTools };
  }
</script>

<div class="wsc" class:compact data-testid="workspace-shell-card">
  {#if !hideWorkspace}
    <div class="wsc-grid">
      <div class="wsc-field">
        <label for="wsc-workspace" class="wsc-label">Workspace directory</label>
        <WorkspaceField
          id="wsc-workspace"
          value={config.workspace ?? ""}
          onChange={(p) => (config = { ...config, workspace: p })}
        />
        <p class="wsc-hint">File tools and the shell run inside this directory. Empty uses an isolated scratch folder.</p>
      </div>

      <div class="wsc-field">
        <label for="wsc-extra-roots" class="wsc-label">Extra directories</label>
        <AdditionalRootsField
          id="wsc-extra-roots"
          roots={config.additionalRoots ?? []}
          onChange={(next) => (config = { ...config, additionalRoots: next })}
        />
        <p class="wsc-hint">Additional folders reachable besides the workspace (read-only unless marked read-write).</p>
      </div>
    </div>
  {/if}

  <div class="wsc-shell" data-mode={effectiveView.shell.mode} data-testid="workspace-shell-section">
    <div class="wsc-shell-head">
      <div class="wsc-shell-title">
        <Icon name="shell" size="sm" />
        <span>Host shell</span>
        <span class="wsc-code">shell-execute</span>
      </div>
      <span data-testid="shell-status-pill">
        <Badge tone={effectiveView.shell.tone}>
          {effectiveView.shell.label}
        </Badge>
      </span>
    </div>

    <p class="wsc-summary" data-testid="shell-status-summary">{effectiveView.shell.summary}</p>

    {#if showExplicitShellSwitch}
      <div class="wsc-switch-row">
        <Switch
          id="wsc-enable-shell"
          label={shellBox.checked ? "Shell enabled" : "Enable host shell"}
          hint={shellBox.hint ?? "Runs commands on this machine (or Docker sandbox below)."}
          checked={shellBox.checked}
          onchange={(checked) => toggleExplicitShell(checked)}
        />
      </div>
    {/if}

    {#if effectiveView.shell.runtimeOptionsAvailable}
      <div class="wsc-opts" data-testid="shell-runtime-options">
        <div class="wsc-opts-grid">
          <div class="wsc-field">
            <label for="wsc-shell-sandbox" class="wsc-label">Runs on</label>
            <Select
              id="wsc-shell-sandbox"
              value={shellOpts.sandbox}
              options={[
                { value: "host", label: "This machine" },
                { value: "docker", label: "Docker sandbox", description: "No host files" },
              ]}
              onchange={(v) => setShell({ sandbox: v === "docker" ? "docker" : "host" })}
            />
          </div>

          <div class="wsc-field">
            <label for="wsc-shell-cwd" class="wsc-label">Shell directory</label>
            <input
              id="wsc-shell-cwd"
              type="text"
              class="cx-control wsc-mono"
              placeholder="workspace root"
              value={shellOpts.cwd}
              onchange={(e) => setShell({ cwd: (e.currentTarget as HTMLInputElement).value })}
            />
          </div>

          <div class="wsc-field">
            <label for="wsc-shell-timeout" class="wsc-label">Timeout (s, 0 = 30)</label>
            <input
              id="wsc-shell-timeout"
              type="number"
              min="0"
              max="3600"
              class="cx-control wsc-mono"
              value={Math.round(shellOpts.timeoutMs / 1000)}
              onchange={(e) =>
                setShell({
                  timeoutMs:
                    Math.max(0, parseInt((e.currentTarget as HTMLInputElement).value || "0", 10)) * 1000,
                })}
            />
          </div>

          <div class="wsc-field">
            <label for="wsc-shell-maxout" class="wsc-label">Output cap (chars, 0 = 4000)</label>
            <input
              id="wsc-shell-maxout"
              type="number"
              min="0"
              class="cx-control wsc-mono"
              value={shellOpts.maxOutputChars}
              onchange={(e) =>
                setShell({
                  maxOutputChars: Math.max(
                    0,
                    parseInt((e.currentTarget as HTMLInputElement).value || "0", 10),
                  ),
                })}
            />
          </div>
        </div>

        <label class="wsc-check">
          <input
            type="checkbox"
            checked={shellOpts.allowUnsafeCwd}
            onchange={(e) => setShell({ allowUnsafeCwd: (e.currentTarget as HTMLInputElement).checked })}
          />
          <span>Allow shell directory outside the workspace</span>
        </label>

        {#if !isPostureManagedShell && (config.terminalTools || config.tools.includes("shell-execute"))}
          <ShellCommandsField bind:config />
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .wsc {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  .wsc.compact {
    gap: 8px;
  }
  .wsc.compact .wsc-grid {
    gap: 10px;
  }
  .wsc.compact .wsc-shell {
    gap: 6px;
    padding: 9px 11px;
  }
  .wsc.compact .wsc-opts {
    gap: 6px;
    padding-top: 5px;
  }
  .wsc.compact .wsc-opts-grid {
    gap: 6px 12px;
  }
  .wsc-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .wsc-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .wsc-label {
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text-2);
  }
  .wsc-hint {
    margin: 0;
    font-size: 11px;
    line-height: 1.4;
    color: var(--cortex-text-3);
  }
  .wsc-shell {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border-radius: var(--cortex-r-panel);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
  }
  .wsc-shell-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .wsc-shell-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .wsc-code {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    font-weight: 400;
    color: var(--cortex-text-3);
  }
  .wsc-summary {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: 1.45;
    color: var(--cortex-text-2);
  }
  .wsc-switch-row {
    padding-top: 2px;
  }
  .wsc-opts {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--cortex-line);
  }
  .wsc-opts-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 12px;
  }
  .wsc-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
  }
  .wsc-check {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    cursor: pointer;
  }
  .wsc-check input {
    accent-color: var(--cortex-accent-fill);
  }
  @media (max-width: 720px) {
    .wsc-grid,
    .wsc-opts-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
