<script lang="ts">
  /** General tab pane for `ChatSessionConfigModal.svelte` (identity, provider/model, prior run, system instructions). */
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import type { ProviderOption } from "$lib/providers.js";
  import { modelSelectOption, type UiModelOption } from "$lib/framework-models.js";
  import type { PanelAgentConfig } from "$lib/components/agent-config/types.js";

  interface Props {
    mode: "create" | "edit";
    name: string;
    config: PanelAgentConfig;
    autoName: boolean;
    selectedRunId: string;
    fromAgentId: string;
    runs: readonly { runId: string; label: string }[];
    savedAgents: readonly { agentId: string; name: string; config: Record<string, unknown> }[];
    providerList: readonly ProviderOption[];
    providerModels: readonly UiModelOption[];
    modelsLoading: boolean;
    modelsError: string | null;
    onRunChange?: (runId: string) => void | Promise<void>;
    onSnapshotAgent?: (agentId: string) => void;
  }

  let {
    mode,
    name = $bindable(""),
    config = $bindable(),
    autoName = $bindable(true),
    selectedRunId = $bindable(""),
    fromAgentId = $bindable(""),
    runs,
    savedAgents,
    providerList,
    providerModels,
    modelsLoading,
    modelsError,
    onRunChange,
    onSnapshotAgent,
  }: Props = $props();

  const modelOptionsForSelect = $derived.by(() => {
    const cur = config.model.trim();
    if (cur && !providerModels.some((m) => m.value === cur)) {
      return [{ value: cur, label: `${cur} (custom)` }, ...providerModels];
    }
    return [...providerModels];
  });
</script>

<div class="cmg-pane" data-testid="config-pane-general">
  <div class="cmg-grid">
    {#if mode === "create"}
      <div class="cmg-field">
        <label class="cmg-label" for="ccm-name">Session name</label>
        <input
          id="ccm-name"
          type="text"
          class="cx-control"
          placeholder="Named from first message if blank"
          bind:value={name}
        />
      </div>
      <div class="cmg-field">
        <label class="cmg-label" for="ccm-from-agent">Start from saved agent</label>
        <Select
          id="ccm-from-agent"
          value={fromAgentId}
          options={[
            { value: "", label: "Blank (defaults)" },
            ...savedAgents.map((a) => ({ value: a.agentId, label: a.name })),
          ]}
          onchange={(v) => {
            fromAgentId = v;
            onSnapshotAgent?.(v);
          }}
        />
      </div>
    {/if}

    <div class="cmg-field">
      <label class="cmg-label" for="ccm-provider">Provider</label>
      <Select
        id="ccm-provider"
        value={config.provider}
        options={providerList.map((p) => ({ value: p.id, label: p.label }))}
        onchange={(p) => (config = { ...config, provider: p, model: "" })}
      />
    </div>

    <div class="cmg-field">
      <label class="cmg-label" for="ccm-model">Model</label>
      {#if modelsLoading}
        <div class="cx-control cmg-muted">Loading models…</div>
      {:else if modelOptionsForSelect.length > 0 && !modelsError}
        <Select
          id="ccm-model"
          bind:value={config.model}
          options={modelOptionsForSelect.map(modelSelectOption)}
        />
      {:else}
        <input
          id="ccm-model"
          type="text"
          class="cx-control cmg-mono"
          placeholder="Provider default"
          bind:value={config.model}
        />
      {/if}
    </div>

    <div class="cmg-field">
      <label class="cmg-label" for="ccm-run">Prior run context (optional)</label>
      <Select
        id="ccm-run"
        value={selectedRunId}
        options={[
          { value: "", label: "None (fresh chat)" },
          ...runs.map((r) => ({ value: r.runId, label: r.label })),
        ]}
        onchange={(v) => {
          selectedRunId = v;
          void onRunChange?.(v);
        }}
      />
    </div>

    <div class="cmg-field cmg-switch-align">
      <Switch
        id="ccm-autoname"
        label="Auto-name chat"
        hint="Generate a concise title after the first exchange."
        bind:checked={autoName}
      />
    </div>
  </div>

  <div class="cmg-field">
    <label class="cmg-label" for="ccm-sysprompt">System instructions</label>
    <textarea
      id="ccm-sysprompt"
      rows={4}
      class="cx-control cmg-textarea"
      placeholder="Instructions added before every turn (optional)"
      bind:value={config.systemPrompt}
    ></textarea>
  </div>
</div>

<style>
  .cmg-pane { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
  .cmg-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 14px; }
  .cmg-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .cmg-switch-align { justify-content: flex-end; padding-bottom: 2px; }
  .cmg-label { font-size: var(--cortex-t-xs); font-weight: 500; color: var(--cortex-text-2); }
  .cmg-mono { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); }
  .cmg-muted { color: var(--cortex-text-3); }
  .cmg-textarea { resize: vertical; min-height: 76px; font-size: var(--cortex-t-sm); line-height: 1.45; }
  @media (max-width: 720px) { .cmg-grid { grid-template-columns: 1fr; } }
</style>
