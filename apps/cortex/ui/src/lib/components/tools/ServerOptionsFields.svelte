<script lang="ts">
  /**
   * A server's two read-only options: which of its tools only read (`readOnly`), and whether to
   * believe the server's own read-only hints (`trustAnnotations`). Shared by the add form and the
   * detail pane's Options tab; both edit an `McpDraft` (`lib/tool-workshop.ts`).
   */
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import { READ_ONLY_MODES } from "$lib/mcp-options.js";
  import { MCP_TRUST_MODE_OPTIONS, MCP_TRUST_MODE_SELECT_OPTIONS } from "$lib/trust-rules.js";
  import type { McpDraft } from "$lib/tool-workshop.js";
  import type { MCPTrustModeWire } from "@reactive-agents/ui-core";

  interface Props {
    draft: McpDraft;
    /** Unique prefix for the control ids (a page can show two of these). */
    idBase: string;
  }
  let { draft = $bindable(), idBase }: Props = $props();
</script>

<div class="of">
  <Field id="{idBase}-trust-mode" label="MCP trust mode" hint="Unset servers use the auto default (trust read-only hints in auto/answer-for-me; ask in strict modes). Explicit Ask every time overrides the auto default. Destructive tools always pause.">
    <Select
      id="{idBase}-trust-mode"
      value={draft.trustMode ?? ""}
      options={MCP_TRUST_MODE_SELECT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
      onchange={(v) => {
        if (v === "") {
          draft.trustMode = undefined;
          draft.trustAnnotations = false;
          return;
        }
        const mode = (MCP_TRUST_MODE_OPTIONS.find((o) => o.value === v)?.value ?? "ask") as MCPTrustModeWire;
        draft.trustMode = mode;
        draft.trustAnnotations = mode === "trust-hints";
        if (mode === "read-only-server") draft.readOnlyMode = "all";
      }}
    />
  </Field>
  <Field id="{idBase}-readonly" label="Read-only tools" hint="Your promise that these tools only read. It keeps them available when a chat or channel is limited to read-only.">
    <Select
      id="{idBase}-readonly"
      value={draft.readOnlyMode}
      options={READ_ONLY_MODES}
      onchange={(v) => (draft.readOnlyMode = READ_ONLY_MODES.find((m) => m.value === v)?.value ?? draft.readOnlyMode)}
    />
  </Field>
  {#if draft.readOnlyMode === "tools"}
    <Field id="{idBase}-readonly-tools" label="Read-only tool names" hint="Comma separated, without the server name prefix.">
      <Input id="{idBase}-readonly-tools" bind:value={draft.readOnlyTools} mono placeholder="get-stats, get-events" describedBy="{idBase}-readonly-tools-hint" />
    </Field>
  {/if}
  <Switch
    id="{idBase}-trust"
    label="Trust the server's read-only hints"
    bind:checked={draft.trustAnnotations}
    hint="The server marks some tools as read-only itself. On: Cortex believes those marks. Off: only what you list above counts."
  />
</div>

<style>
  .of { display: grid; gap: 12px; }
</style>
