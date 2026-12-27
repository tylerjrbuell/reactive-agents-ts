<script lang="ts">
  /**
   * Shell and workspace as its own section (Lab builder nav): backed by the shared
   * `WorkspaceShellCard` policy component so Lab Builder, Saved Agents, Beacon,
   * and Chat Session Config all share one calm, truthful shell surface.
   */
  import ConfigSection from "../ConfigSection.svelte";
  import WorkspaceShellCard from "$lib/components/policy/WorkspaceShellCard.svelte";
  import { rootsSummary } from "$lib/additional-roots.js";
  import { resolveEffectivePolicyView, type PolicySurface } from "$lib/effective-policy.js";
  import type { PanelAgentConfig } from "../types.js";

  interface Props {
    config: PanelAgentConfig;
    surface?: PolicySurface;
    open: boolean;
    onToggle: () => void;
    shellPresets: Record<string, string[]>;
  }
  let { config = $bindable(), surface = "desk", open, onToggle, shellPresets }: Props = $props();

  const view = $derived(
    resolveEffectivePolicyView({
      surface,
      config,
    }),
  );
</script>

<ConfigSection id="shell" icon="shell" title="Shell and workspace" {open} {onToggle}>
  {#snippet head()}
    <span class="truncate">{view.shell.label}{config.workspace ? ` · ${config.workspace}` : ""}{(config.additionalRoots ?? []).length > 0 ? ` · ${rootsSummary(config.additionalRoots ?? [])}` : ""}</span>
  {/snippet}
  <WorkspaceShellCard bind:config {surface} {view} {shellPresets} />
</ConfigSection>
