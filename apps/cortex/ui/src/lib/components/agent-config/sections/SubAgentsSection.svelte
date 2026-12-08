<script lang="ts">
  import ConfigSection from "../ConfigSection.svelte";
  import ListField from "$lib/components/ListField.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import { defaultConfig, type CortexAgentToolConfig } from "$lib/types/agent-config.js";
  import type { PanelAgentConfig } from "../types.js";

  interface Props {
    config: PanelAgentConfig;
    open: boolean;
    onToggle: () => void;
  }
  let { config = $bindable(), open, onToggle }: Props = $props();

  const ACCESS_OPTIONS = [
    { value: "inherit", label: "Inherit (everything offered)" },
    { value: "read-only", label: "Read-only" },
  ];

  function addLocalAgentTool() {
    const base = defaultConfig();
    const n = (config.agentTools ?? base.agentTools).length + 1;
    const entry: CortexAgentToolConfig = {
      kind: "local",
      toolName: `researcher_${n}`,
      agent: { name: `Researcher ${n}`, maxIterations: 8, tools: ["web-search"] },
    };
    config = { ...config, agentTools: [...(config.agentTools ?? base.agentTools), entry] };
  }

  function addRemoteAgentTool() {
    const base = defaultConfig();
    const entry: CortexAgentToolConfig = {
      kind: "remote",
      toolName: `remote_agent_${(config.agentTools ?? base.agentTools).length + 1}`,
      remoteUrl: "http://127.0.0.1:8000",
    };
    config = { ...config, agentTools: [...(config.agentTools ?? base.agentTools), entry] };
  }

  function removeAgentToolAt(index: number) {
    const base = defaultConfig();
    const agentTools = [...(config.agentTools ?? base.agentTools)];
    agentTools.splice(index, 1);
    config = { ...config, agentTools };
  }

  function patchAgentTool(index: number, next: CortexAgentToolConfig) {
    const base = defaultConfig();
    const agentTools = [...(config.agentTools ?? base.agentTools)];
    agentTools[index] = next;
    config = { ...config, agentTools };
  }

  // ── Dynamic sub-agents (`.withDynamicSubAgents`) ───────────────────────
  const dynamic = $derived(config.dynamicSubAgents ?? { enabled: false, maxIterations: 8 });

  function patchDynamic(next: Partial<PanelAgentConfig["dynamicSubAgents"]>) {
    config = { ...config, dynamicSubAgents: { ...dynamic, maxIterations: dynamic.maxIterations ?? 8, ...next } };
  }

  /** Empty or 0 = unset: spawned agents get no spawn tool of their own (the framework default). */
  function setRecursionDepth(raw: string) {
    const n = parseInt(raw, 10);
    patchDynamic({ maxRecursionDepth: Number.isFinite(n) && n > 0 ? n : undefined });
  }

  /** Empty = unset (children run on the parent's model). */
  function setSpawnModel(raw: string) {
    patchDynamic({ model: raw.trim() || undefined });
  }

  /** `allow` / `deny` for the tools a spawned agent may use; both empty drops `tools` entirely. */
  function setToolPolicy(key: "allow" | "deny", next: string[] | undefined) {
    const tools = { ...dynamic.tools, [key]: next };
    patchDynamic({ tools: tools.allow || tools.deny || tools.access ? tools : undefined });
  }

  /** `"inherit"` (the framework default) is stored as unset; only `"read-only"` is kept. */
  function setAccess(raw: string) {
    const tools = { ...dynamic.tools, access: raw === "read-only" ? ("read-only" as const) : undefined };
    patchDynamic({ tools: tools.allow || tools.deny || tools.access ? tools : undefined });
  }

  function setAgentToolAccess(index: number, at: Extract<CortexAgentToolConfig, { kind: "local" }>, raw: string) {
    patchAgentTool(index, { ...at, agent: { ...at.agent, access: raw === "read-only" ? "read-only" : undefined } });
  }
</script>

<ConfigSection id="subagents" icon="agents" title="Sub-agents" {open} {onToggle}>
  {#snippet head()}
      <span>{(config.agentTools ?? []).length} registered{dynamic.enabled ? " · spawn on" : ""}</span>
  {/snippet}
        <div class="acp-group">
          <label class="acp-check">
            <input type="checkbox"
              checked={dynamic.enabled}
              onchange={() => patchDynamic({ enabled: !dynamic.enabled })} />
            <span>
              <span class="acp-check-t">Dynamic sub-agents</span>
              <span class="acp-hint">Gives the agent <code>spawn-agent</code> to hand work to a new agent while it runs.</span>
            </span>
          </label>
          {#if dynamic.enabled}
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label for="dyn-sub-max" class="config-label">Spawn max iterations</label>
                <input id="dyn-sub-max" type="number" min="1" max="50" step="1"
                  value={dynamic.maxIterations ?? 8}
                  oninput={(e) => patchDynamic({
                    enabled: true,
                    maxIterations: Math.max(1, parseInt((e.target as HTMLInputElement).value || "8", 10)),
                  })}
                  class="config-input" />
              </div>
              <div>
                <label for="dyn-sub-depth" class="config-label">Nested spawning depth</label>
                <input id="dyn-sub-depth" type="number" min="1" max="10" step="1"
                  placeholder="off"
                  value={dynamic.maxRecursionDepth ?? ""}
                  oninput={(e) => setRecursionDepth((e.target as HTMLInputElement).value)}
                  class="config-input acp-mono" />
              </div>
            </div>
            <p class="acp-hint">
              Empty: spawned agents cannot spawn their own. A number lets them hand work on, up to that many levels deep (<code>maxRecursionDepth</code>).
            </p>
            <div>
              <label for="dyn-sub-model" class="config-label">Spawn model</label>
              <input id="dyn-sub-model" class="config-input acp-mono" placeholder="the parent's model"
                value={dynamic.model ?? ""}
                oninput={(e) => setSpawnModel((e.target as HTMLInputElement).value)} />
              <p class="acp-hint">Model a spawned agent runs on when the spawn call names none (<code>model</code>).</p>
            </div>
            <div>
              <label for="dyn-sub-allowed-models" class="config-label">Models the agent may pick</label>
              <ListField id="dyn-sub-allowed-models" mode="list" value={dynamic.allowedModels}
                placeholder="A model name, then Enter"
                onChange={(next) => patchDynamic({ allowedModels: Array.isArray(next) ? next : undefined })} />
              <p class="acp-hint">Empty: the parent's LLM cannot choose a model per spawn (<code>allowedModels</code>).</p>
            </div>
            <div>
              <label for="dyn-sub-tools-allow" class="config-label">Tools a spawned agent may use</label>
              <ListField id="dyn-sub-tools-allow" mode="list" value={dynamic.tools?.allow}
                placeholder="A tool name, then Enter"
                onChange={(next) => setToolPolicy("allow", Array.isArray(next) ? next : undefined)} />
              <p class="acp-hint">Empty: no narrowing (<code>tools.allow</code>).</p>
            </div>
            <div>
              <label for="dyn-sub-tools-deny" class="config-label">Tools a spawned agent may never use</label>
              <ListField id="dyn-sub-tools-deny" mode="list" value={dynamic.tools?.deny}
                placeholder="A tool name, then Enter"
                onChange={(next) => setToolPolicy("deny", Array.isArray(next) ? next : undefined)} />
              <p class="acp-hint">Deny always wins over allow (<code>tools.deny</code>).</p>
            </div>
            <label class="acp-check">
              <input type="checkbox" id="dyn-sub-charter"
                checked={dynamic.charter === true}
                onchange={() => patchDynamic({ charter: dynamic.charter === true ? undefined : true })} />
              <span>
                <span class="acp-check-t">Delegate charter</span>
                <span class="acp-hint">Opt-in. Opens each spawned agent's prompt with the delegate charter. Off (default): the bare directive only (<code>charter</code>).</span>
              </span>
            </label>
            <div>
              <label for="dyn-sub-access" class="config-label">Tool access</label>
              <Select id="dyn-sub-access" class="config-input" value={dynamic.tools?.access ?? "inherit"}
                options={ACCESS_OPTIONS} onchange={setAccess} />
              <p class="acp-hint">
                Read-only: a spawned agent gets only tools known not to mutate external state; tools with no read-only annotation are excluded. A spawn call can only tighten this, never loosen it (<code>tools.access</code>).
              </p>
            </div>
          {/if}
        </div>
        <span class="config-label mb-0">Named sub-agents</span>
        <div class="flex flex-wrap gap-2">
          <Button size="sm" icon="plus" onclick={addLocalAgentTool}>Local sub-agent</Button>
          <Button size="sm" icon="plus" onclick={addRemoteAgentTool}>Remote agent (A2A URL)</Button>
        </div>
        {#each config.agentTools ?? [] as at, i (i)}
          <div class="acp-card">
            <div class="flex items-center justify-between gap-2">
              <span class="acp-check-t">{at.kind === "remote" ? "Remote agent" : "Local sub-agent"} {i + 1}</span>
              <Button size="sm" variant="danger" icon="trash" onclick={() => removeAgentToolAt(i)}>Remove</Button>
            </div>
            {#if at.kind === "remote"}
              <div class="grid grid-cols-2 gap-2">
                <div>
                  <label class="config-label" for={`subagent-r-${i}-tool`}>Tool name</label>
                  <input id={`subagent-r-${i}-tool`} class="config-input" value={at.toolName}
                    oninput={(e) => patchAgentTool(i, { ...at, toolName: (e.target as HTMLInputElement).value })} />
                </div>
                <div class="col-span-2">
                  <label class="config-label" for={`subagent-r-${i}-url`}>Remote URL</label>
                  <input id={`subagent-r-${i}-url`} class="config-input font-mono text-[11px]" value={at.remoteUrl}
                    oninput={(e) => patchAgentTool(i, { ...at, remoteUrl: (e.target as HTMLInputElement).value })} />
                </div>
              </div>
            {:else}
              <div class="grid grid-cols-2 gap-2">
                <div>
                  <label class="config-label" for={`subagent-l-${i}-tool`}>Tool name</label>
                  <input id={`subagent-l-${i}-tool`} class="config-input" value={at.toolName}
                    oninput={(e) => patchAgentTool(i, { ...at, toolName: (e.target as HTMLInputElement).value })} />
                </div>
                <div>
                  <label class="config-label" for={`subagent-l-${i}-display`}>Display name</label>
                  <input id={`subagent-l-${i}-display`} class="config-input" value={at.agent.name}
                    oninput={(e) => patchAgentTool(i, { ...at, agent: { ...at.agent, name: (e.target as HTMLInputElement).value } })} />
                </div>
                <div class="col-span-2">
                  <label class="config-label" for={`subagent-l-${i}-desc`}>Description</label>
                  <input id={`subagent-l-${i}-desc`} class="config-input" value={at.agent.description ?? ""}
                    oninput={(e) => patchAgentTool(i, { ...at, agent: { ...at.agent, description: (e.target as HTMLInputElement).value } })} />
                </div>
                <div>
                  <label class="config-label" for={`subagent-l-${i}-provider`}>Provider <span class="normal-case text-text-3/70">(optional)</span></label>
                  <input id={`subagent-l-${i}-provider`} class="config-input" value={at.agent.provider ?? ""} placeholder="inherit"
                    oninput={(e) => patchAgentTool(i, { ...at, agent: { ...at.agent, provider: (e.target as HTMLInputElement).value || undefined } })} />
                </div>
                <div>
                  <label class="config-label" for={`subagent-l-${i}-model`}>Model <span class="normal-case text-text-3/70">(optional)</span></label>
                  <input id={`subagent-l-${i}-model`} class="config-input" value={at.agent.model ?? ""} placeholder="inherit"
                    oninput={(e) => patchAgentTool(i, { ...at, agent: { ...at.agent, model: (e.target as HTMLInputElement).value || undefined } })} />
                </div>
                <div>
                  <label class="config-label" for={`subagent-l-${i}-maxiter`}>Max iterations</label>
                  <input id={`subagent-l-${i}-maxiter`} type="number" min="1" max="50" class="config-input" value={at.agent.maxIterations ?? 8}
                    oninput={(e) => patchAgentTool(i, {
                      ...at,
                      agent: { ...at.agent, maxIterations: Math.max(1, parseInt((e.target as HTMLInputElement).value || "8", 10)) },
                    })} />
                </div>
                <div class="col-span-2">
                  <label class="config-label" for={`subagent-l-${i}-tools`}>Sub-agent tools <span class="normal-case text-text-3/70">(comma-separated)</span></label>
                  <input id={`subagent-l-${i}-tools`} class="config-input font-mono text-[11px]"
                    value={(at.agent.tools ?? []).join(", ")}
                    oninput={(e) => {
                      const raw = (e.target as HTMLInputElement).value;
                      const tools = raw.split(",").map((s) => s.trim()).filter(Boolean);
                      patchAgentTool(i, { ...at, agent: { ...at.agent, tools: tools.length ? tools : undefined } });
                    }} />
                </div>
                <div class="col-span-2">
                  <label class="config-label" for={`subagent-l-${i}-access`}>Tool access</label>
                  <Select id={`subagent-l-${i}-access`} class="config-input" value={at.agent.access ?? "inherit"}
                    options={ACCESS_OPTIONS} onchange={(v) => setAgentToolAccess(i, at, v)} />
                  <p class="acp-hint">Read-only keeps only tools known not to mutate external state (<code>agent.access</code>).</p>
                </div>
                <div class="col-span-2">
                  <label class="config-label" for={`subagent-l-${i}-sysprompt`}>System prompt</label>
                  <textarea id={`subagent-l-${i}-sysprompt`} rows="2" class="config-input resize-none" value={at.agent.systemPrompt ?? ""}
                    oninput={(e) => patchAgentTool(i, { ...at, agent: { ...at.agent, systemPrompt: (e.target as HTMLInputElement).value || undefined } })}></textarea>
                </div>
              </div>
            {/if}
          </div>
        {/each}
</ConfigSection>
