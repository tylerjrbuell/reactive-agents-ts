<script lang="ts">
  /**
   * Beacon's prompt bar (spec section 8): the model chip (opens the full
   * agent blueprint, `AgentConfigPanel`, above the bar), the task input, the
   * prompt library and Run. Runs through `stageStore.submitPrompt` (the page
   * passes `onSubmit`). `focus()` serves the R shortcut.
   */
  import { onMount } from "svelte";
  import { settings } from "$lib/stores/settings.js";
  import AgentConfigPanel from "$lib/components/AgentConfigPanel.svelte";
  import EffectivePolicyStrip from "$lib/components/policy/EffectivePolicyStrip.svelte";
  import PromptPickerButton from "$lib/components/PromptPickerButton.svelte";
  import { offerPromptTools } from "$lib/prompt-tools-offer.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import { type AgentConfig, defaultConfig } from "$lib/types/agent-config.js";
  import { clickOutside } from "$lib/actions/click-outside.js";
  import { fetchToolCatalogSummary, normalizeToolPosture, type ToolCatalogSummary } from "$lib/tool-posture.js";
  import { resolveEffectivePolicyView } from "$lib/effective-policy.js";

  interface Props {
    placeholder?: string;
    loading?: boolean;
    /** Show the prompt library button (the first-run bar leaves it out). */
    library?: boolean;
    onSubmit?: (prompt: string, config: AgentConfig) => void;
  }
  let {
    placeholder = "Describe a task to run as a new agent",
    loading = false,
    library = true,
    onSubmit,
  }: Props = $props();

  let value = $state("");
  let inputEl = $state<HTMLInputElement | null>(null);
  let expanded = $state(false);
  /** The model chip's wrapper: a press on it toggles the panel, so it is not an outside press. */
  let chipWrap = $state<HTMLElement>();
  let config = $state<AgentConfig>(defaultConfig());
  let catalogSummary = $state<ToolCatalogSummary | null>(null);

  onMount(() => {
    settings.init();
    const s = settings.get();
    config = {
      ...defaultConfig(),
      provider: s.defaultProvider,
      model: s.defaultModel ?? "",
      toolPosture: normalizeToolPosture(s.defaultToolPosture, "auto"),
    };
    void fetchToolCatalogSummary().then((sum) => {
      if (sum) catalogSummary = sum;
    });
    const unsub = settings.subscribe((s) => {
      if (!expanded) {
        config = {
          ...config,
          provider: s.defaultProvider,
          model: s.defaultModel ?? "",
          toolPosture: normalizeToolPosture(s.defaultToolPosture, "auto"),
        };
      }
    });
    return unsub;
  });

  export function focus() { inputEl?.focus(); }

  function handleSubmit() {
    const trimmed = value.trim();
    if (!trimmed || loading) return;
    onSubmit?.(trimmed, config);
    value = "";
    expanded = false;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSubmit(); }
    if (e.key === "Escape") expanded = false;
  }

  /** `ollama / qwen3:14b`, or the provider alone while no model is chosen. */
  const modelLabel = $derived([config.provider, config.model].filter(Boolean).join(" / ") || "Choose a model");
  const policyView = $derived(
    resolveEffectivePolicyView({
      surface: "desk",
      config,
      catalogSummary,
    }),
  );
  const beaconPolicyLabel = $derived(`${policyView.postureShortLabel} · ${policyView.tools.countsLabel}`);
</script>

<div class="bar">
  <div class="anchor">
    {#if expanded}
      <div
        class="config"
        role="region"
        aria-label="Agent settings for this run"
        use:clickOutside={{ onclose: () => (expanded = false), ignore: [chipWrap] }}
      >
        <div class="config-strip">
          <EffectivePolicyStrip view={policyView} compact testId="beacon-policy-strip" />
        </div>
        <AgentConfigPanel bind:config surface="desk" compact={false} />
      </div>
    {/if}
    <div class="prompt">
      <span class="chip-wrap" bind:this={chipWrap}>
        <Chip icon="model" data on={expanded} title="Agent settings for this run" onclick={() => (expanded = !expanded)}>{modelLabel}</Chip>
        <span data-testid="beacon-policy-pill" class="chip-wrap">
          <Chip icon="shield" data on={expanded} title={policyView.postureSummary} onclick={() => (expanded = !expanded)}>{beaconPolicyLabel}</Chip>
        </span>
      </span>
      <input
        bind:this={inputEl}
        bind:value
        type="text"
        data-cortex-beacon-prompt
        aria-label="Task for a new agent"
        {placeholder}
        disabled={loading}
        onkeydown={handleKeydown}
      />
      {#if library}
        <PromptPickerButton
          types={["task", "snippet"]}
          defaultSaveType="task"
          fillVariables
          onSelect={(body, prompt) => {
            value = body;
            inputEl?.focus();
            void offerPromptTools(prompt, { getCfg: () => config, apply: (patch) => { config = { ...config, ...patch }; } });
          }}
        />
      {/if}
      <Button variant="primary" icon="send" disabled={!value.trim() || loading} onclick={handleSubmit}>
        {loading ? "Starting…" : "Run"}
      </Button>
    </div>
  </div>
</div>

<style>
  .bar { position: relative; z-index: 2; padding: 12px 32px 20px; }
  .anchor { position: relative; max-width: 820px; margin: 0 auto; }
  .config {
    position: absolute;
    left: 0;
    right: 0;
    bottom: calc(100% + 8px);
    max-height: 60vh;
    overflow-y: auto;
    padding: 16px;
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    border: 1px solid var(--cortex-line-strong);
    box-shadow: var(--cortex-shadow-pop);
  }
  .config-strip { margin-bottom: 10px; }
  .prompt {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 6px 6px 8px;
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    border: 1px solid var(--cortex-line-strong);
  }
  .prompt:focus-within { border-color: var(--cortex-accent); box-shadow: 0 0 0 3px var(--cortex-accent-tint); }
  .chip-wrap { display: contents; }
  .prompt :global(.cx-chip) { max-width: 220px; overflow: hidden; text-overflow: ellipsis; flex: none; }
  input {
    flex: 1;
    min-width: 0;
    border: 0;
    background: transparent;
    color: var(--cortex-text);
    font: 400 var(--cortex-t-md) var(--cortex-font-ui);
    padding: 6px 4px;
    outline: none;
  }
  input::placeholder { color: var(--cortex-text-3); }
  @media (max-width: 640px) { .bar { padding: 8px 12px 12px; } }
</style>
