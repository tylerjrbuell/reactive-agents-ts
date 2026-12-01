<script lang="ts">
  /**
   * Attach saved MCP servers to an agent: the shared tool picker plus the effects strip. Shared by the
   * Builder and the chat panel (both render it through `ToolsSection`). The picker (`McpToolPicker`)
   * holds the rule, `lib/tool-selection.ts`: attached = every tool of the server, naming tools = just
   * those. It writes the same `tools` and `mcpServerIds` fields as before and adds no config path.
   * Row and strip words: `lib/mcp-attach.ts`.
   */
  import McpEffectsStrip from "$lib/components/McpEffectsStrip.svelte";
  import McpToolPicker from "$lib/components/McpToolPicker.svelte";
  import type { AttachServer } from "$lib/mcp-attach.js";
  import type { PanelAgentConfig } from "$lib/components/agent-config/types.js";

  interface Props {
    /** The config being edited; the picker writes `tools` and `mcpServerIds` only. */
    config: PanelAgentConfig;
    servers: readonly AttachServer[];
    onRefresh: () => void | Promise<void>;
  }
  let { config = $bindable(), servers, onRefresh }: Props = $props();
</script>

<div class="mcpa">
  <McpToolPicker bind:value={config} {servers} {onRefresh} id="mcpa" />
  <McpEffectsStrip {config} {servers} />
</div>

<style>
  .mcpa { display: grid; gap: 8px; }
</style>
