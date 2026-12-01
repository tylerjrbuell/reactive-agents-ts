<script lang="ts">
  import ConfigSection from "../ConfigSection.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import HighlightedField from "$lib/components/HighlightedField.svelte";
  import ListField from "$lib/components/ListField.svelte";
  import { defaultConfig, type AgentConfig, type AgentPersona } from "$lib/types/agent-config.js";
  import type { PanelAgentConfig } from "../types.js";

  interface Props {
    config: PanelAgentConfig;
    open: boolean;
    onToggle: () => void;
  }
  let { config = $bindable(), open, onToggle }: Props = $props();

  /** Edits one or more persona fields; the rest of the persona (and config) stays. */
  const setPersona = (patch: Partial<AgentPersona>) =>
    (config = { ...config, persona: { ...(config.persona ?? defaultConfig().persona), ...patch } });
  const valueOf = (e: Event) => (e.target as HTMLInputElement | HTMLTextAreaElement).value;
</script>

<ConfigSection id="persona" icon="chat" title="Persona" {open} {onToggle}>
  {#snippet head()}
      <Badge tone={config.persona?.enabled ? "accent" : "neutral"}>{config.persona?.enabled ? (config.persona.name?.trim() || config.persona.role?.trim() || "Custom") : "Off"}</Badge>
  {/snippet}
        <label class="flex items-center gap-3 cursor-pointer">
          <input type="checkbox"
            checked={config.persona?.enabled ?? false}
            onchange={() => setPersona({ enabled: !(config.persona?.enabled ?? false) })}
            class="accent-accent-fill w-3.5 h-3.5" />
          <div>
            <div class="acp-check-t">Enable persona</div>
            <div class="acp-hint">Shape agent behaviour with a named role and communication style</div>
          </div>
        </label>
        {#if config.persona?.enabled}
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label for="persona-name" class="config-label">Name <span class="text-text-3/70 font-normal">(defaults to the agent name)</span></label>
              <HighlightedField
                id="persona-name"
                value={config.persona.name}
                oninput={(e) => setPersona({ name: valueOf(e) })}
                placeholder="e.g. Ada"
                frameClass="ci-frame" textClass="ci-text" />
            </div>
            <div>
              <label for="persona-role" class="config-label">Role <span class="text-text-3/70 font-normal">(e.g. research assistant)</span></label>
              <HighlightedField
                id="persona-role"
                value={config.persona.role}
                oninput={(e) => setPersona({ role: valueOf(e) })}
                placeholder="e.g. senior research analyst"
                frameClass="ci-frame" textClass="ci-text" />
            </div>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label for="persona-tone" class="config-label">Tone</label>
              <Select
                id="persona-tone"
                value={config.persona.tone}
                onchange={(v) => setPersona({ tone: v as AgentConfig["persona"]["tone"] })}
                class="config-input"
                options={[
                  { value: "concise", label: "Concise", description: "Brief, direct" },
                  { value: "formal", label: "Formal", description: "Professional" },
                  { value: "casual", label: "Casual", description: "Conversational" },
                  { value: "technical", label: "Technical", description: "Precise, expert" },
                ]} />
            </div>
            <div>
              <label for="persona-response-style" class="config-label">Response Style</label>
              <Select
                id="persona-response-style"
                value={config.persona.responseStyle}
                onchange={(v) => setPersona({ responseStyle: v as AgentConfig["persona"]["responseStyle"] })}
                class="config-input"
                options={[
                  { value: "prose", label: "Prose", description: "Narrative paragraphs" },
                  { value: "bullet-points", label: "Bullets", description: "Scannable lists" },
                  { value: "structured", label: "Structured", description: "Headers and sections" },
                ]} />
            </div>
          </div>
          <div>
            <label for="persona-traits" class="config-label">Traits</label>
            <ListField
              id="persona-traits"
              mode="list"
              value={config.persona.traits}
              placeholder="A trait, then Enter (e.g. analytical)"
              onChange={(next) => setPersona({ traits: Array.isArray(next) ? next : [] })} />
          </div>
          <div>
            <label for="persona-background" class="config-label">Background <span class="text-text-3/70 font-normal">(expertise or context the agent draws on)</span></label>
            <HighlightedField
              multiline
              id="persona-background"
              value={config.persona.background}
              oninput={(e) => setPersona({ background: valueOf(e) })}
              placeholder="e.g. ten years in site reliability"
              rows={2}
              frameClass="ci-frame" textClass="ci-text resize-none" />
          </div>
          <div>
            <label for="persona-instructions" class="config-label">Instructions <span class="text-text-3/70 font-normal">(explicit behaviour rules)</span></label>
            <HighlightedField
              multiline
              id="persona-instructions"
              value={config.persona.instructions}
              oninput={(e) => setPersona({ instructions: valueOf(e) })}
              placeholder="e.g. cite a source for every claim"
              rows={3}
              frameClass="ci-frame" textClass="ci-text resize-none" />
          </div>
        {/if}
</ConfigSection>
