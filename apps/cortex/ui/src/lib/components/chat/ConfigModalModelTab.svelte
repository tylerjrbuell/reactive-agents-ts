<script lang="ts">
  /** Model & Loop tab pane for `ChatSessionConfigModal.svelte` (strategy, thinking, limits, Auto-compact toggle). */
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import type { PanelAgentConfig } from "$lib/components/agent-config/types.js";

  interface Props {
    config: PanelAgentConfig;
    autoCompact: boolean;
    strategies: readonly { readonly value: string; readonly label: string }[];
  }

  let { config = $bindable(), autoCompact = $bindable(true), strategies }: Props = $props();

  const thinkingChoice = $derived(
    config.thinking === true ? "on" : config.thinking === false ? "off" : "auto",
  );

  function setThinking(choice: "auto" | "on" | "off"): void {
    if (choice === "auto") {
      const { thinking: _drop, ...rest } = config;
      config = rest as PanelAgentConfig;
    } else {
      config = { ...config, thinking: choice === "on" };
    }
  }
</script>

<div class="cmm-pane" data-testid="config-pane-model">
  <div class="cmm-grid">
    <div class="cmm-field">
      <label class="cmm-label" for="ccm-strategy">Reasoning strategy</label>
      <Select
        id="ccm-strategy"
        value={config.strategy}
        options={[...strategies]}
        onchange={(v) => (config = { ...config, strategy: v })}
      />
    </div>

    <div class="cmm-field">
      <span class="cmm-label" id="ccm-thinking-lbl">Extended thinking</span>
      <div class="cmm-seg" role="radiogroup" aria-labelledby="ccm-thinking-lbl">
        {#each [["auto", "Auto"], ["on", "On"], ["off", "Off"]] as [val, lbl] (val)}
          <button
            type="button"
            role="radio"
            aria-checked={thinkingChoice === val}
            class:active={thinkingChoice === val}
            onclick={() => setThinking(val as "auto" | "on" | "off")}
          >
            {lbl}
          </button>
        {/each}
      </div>
    </div>

    <div class="cmm-field">
      <label class="cmm-label" for="ccm-max-iter">Max iterations</label>
      <input
        id="ccm-max-iter"
        type="number"
        min="1"
        max="200"
        class="cx-control cmm-mono"
        bind:value={config.maxIterations}
      />
    </div>

    <div class="cmm-field">
      <label class="cmm-label" for="ccm-temp">
        Temperature <span class="cmm-mono cmm-muted">{config.temperature.toFixed(2)}</span>
      </label>
      <input
        id="ccm-temp"
        type="range"
        min="0"
        max="1"
        step="0.05"
        class="cmm-range"
        bind:value={config.temperature}
      />
    </div>

    <div class="cmm-field">
      <label class="cmm-label" for="ccm-max-tok">Max output tokens (0 = default)</label>
      <input
        id="ccm-max-tok"
        type="number"
        min="0"
        max="200000"
        step="256"
        class="cx-control cmm-mono"
        bind:value={config.maxTokens}
      />
    </div>

    <div class="cmm-field">
      <label class="cmm-label" for="ccm-num-ctx">Context window (numCtx, 0 = default)</label>
      <input
        id="ccm-num-ctx"
        type="number"
        min="0"
        max="1048576"
        step="1024"
        class="cx-control cmm-mono"
        bind:value={config.numCtx}
      />
    </div>
  </div>

  <div class="cmm-toggles">
    <Switch
      id="ccm-autocompact"
      label="Auto-compact context"
      hint="Compact older turns automatically at ~75–80% of input budget, preserving pinned tools, skills, and key facts."
      bind:checked={autoCompact}
    />
    <Switch
      id="ccm-durable"
      label="Durable execution"
      hint="Checkpoint turns so paused approvals and interruptions can resume cleanly."
      checked={config.durableRuns.enabled}
      onchange={(on) => (config = { ...config, durableRuns: { enabled: on } })}
    />
    <Switch
      id="ccm-strat-switch"
      label="Switch strategy when stuck"
      hint="Allow adaptive fallback if the reasoning loop stops progressing."
      checked={config.strategySwitching}
      onchange={(on) => (config = { ...config, strategySwitching: on })}
    />
  </div>
</div>

<style>
  .cmm-pane { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
  .cmm-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 14px; }
  .cmm-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .cmm-label { display: flex; align-items: center; justify-content: space-between; font-size: var(--cortex-t-xs); font-weight: 500; color: var(--cortex-text-2); }
  .cmm-mono { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); }
  .cmm-muted { color: var(--cortex-text-3); }
  .cmm-seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); width: fit-content; }
  .cmm-seg button { height: 26px; padding: 0 12px; border: 0; border-radius: 6px; background: transparent; color: var(--cortex-text-2); font: inherit; font-size: var(--cortex-t-xs); cursor: pointer; }
  .cmm-seg button.active { background: var(--cortex-surface-1); color: var(--cortex-text); font-weight: 500; }
  .cmm-range { width: 100%; accent-color: var(--cortex-accent-fill); }
  .cmm-toggles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 16px; padding-top: 8px; border-top: 1px solid var(--cortex-line); }
  @media (max-width: 720px) { .cmm-grid, .cmm-toggles { grid-template-columns: 1fr; } }
</style>
