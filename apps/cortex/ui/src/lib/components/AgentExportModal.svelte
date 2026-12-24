<script lang="ts">
  /**
   * Export the agent. Both formats come from the server over the AgentConfig Cortex
   * builds from: TypeScript is the framework's `agentConfigToSource`
   * (`POST /api/agent-config/source`), JSON is an Open Agent Spec agent file from
   * `agentConfigToAgentSpec` (`POST /api/agent-config/file`) that code, `rax` and
   * the Lab's Import all read. Each lists the Cortex-only settings it leaves out.
   */
  import type { AgentConfig } from "$lib/types/agent-config.js";
  import {
    agentExportFilename,
    fetchAgentFile,
    fetchAgentSource,
    type AgentFile,
    type AgentSource,
    type ServerResult,
  } from "$lib/agent-export.js";
  import { toast, toastCopied } from "$lib/stores/toast-store.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";

  interface Props {
    config: AgentConfig;
    name: string;
    onClose: () => void;
  }
  const { config, name, onClose }: Props = $props();

  let format = $state<"ts" | "json">("ts");
  let ts = $state<ServerResult<AgentSource> | null>(null);
  let file = $state<ServerResult<AgentFile> | null>(null);
  /** Bundle the referenced non-secret global variables with the export (default off; secrets are never included). */
  let includeVariables = $state(false);

  $effect(() => {
    const cfg = config;
    const n = name;
    const include = includeVariables;
    ts = null;
    file = null;
    let live = true;
    void fetchAgentSource(cfg, n, undefined, include).then((r) => {
      if (live) ts = r;
    });
    void fetchAgentFile(cfg, n, undefined, include).then((r) => {
      if (live) file = r;
    });
    return () => {
      live = false;
    };
  });

  const current = $derived(format === "ts" ? ts : file);
  const code = $derived(
    format === "ts"
      ? (ts?.ok ? ts.value.source : "")
      : (file?.ok ? `${JSON.stringify(file.value.document, null, 2)}\n` : ""),
  );
  const filename = $derived(agentExportFilename(name, format === "ts" ? "ts" : "agent.json"));
  const notIncluded = $derived(
    format === "ts" ? (ts?.ok ? ts.value.notInCode : []) : (file?.ok ? file.value.notInFile : []),
  );
  const noun = $derived(format === "ts" ? "code" : "file");
  const globals = $derived(ts?.ok ? ts.value.referencedGlobals : file?.ok ? file.value.referencedGlobals : { plain: 0, secret: 0 });
  const variablesHint = $derived(
    globals.plain + globals.secret === 0
      ? "This agent references no global variables. Secrets are never included."
      : `${globals.plain} variable${globals.plain === 1 ? "" : "s"} written with ${globals.plain === 1 ? "its value" : "their values"}${globals.secret > 0 ? `, ${globals.secret} secret${globals.secret === 1 ? "" : "s"} by name only` : ""}. Secrets are never included.`,
  );

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      toastCopied(`${filename} copied to the clipboard`);
    } catch {
      toast.error("Copy failed");
    }
  }

  function download() {
    const blob = new Blob([code], { type: format === "ts" ? "text/typescript" : "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }
</script>

<Overlay open title={`Export ${name || "agent"}`} onclose={onClose} width={760}>
  <div class="flex min-w-0 flex-col gap-3">
    <div class="flex gap-1" role="group" aria-label="Format">
      <Chip on={format === "ts"} onclick={() => (format = "ts")}>TypeScript</Chip>
      <Chip on={format === "json"} onclick={() => (format = "json")}>Agent file (JSON)</Chip>
    </div>

    {#if current === null}
      <p class="m-0 text-[13px] text-text-2">Writing the {noun}…</p>
    {:else if !current.ok}
      <p class="m-0 text-[13px] text-bad" role="alert">Could not export this agent: {current.error}</p>
    {:else}
      <pre
        class="m-0 max-h-[50vh] min-w-0 max-w-full overflow-auto rounded-md border border-line bg-surface-1 p-3 font-mono text-[12px] leading-relaxed text-text whitespace-pre"
        aria-label={format === "ts" ? "Exported code" : "Exported agent file"}>{code}</pre>
    {/if}

    {#if format === "json" && current?.ok}
      <p class="m-0 text-[12px] text-text-2">
        An Open Agent Spec agent file. Load it in code with <code class="font-mono text-[11px] text-io">loadAgentFile</code>,
        or with the Lab's Import. Secrets are not in it: keys and MCP credentials are named, not written.
      </p>
    {/if}

    <Switch id="export-include-variables" label="Include referenced variables" hint={variablesHint} bind:checked={includeVariables} />

    {#if notIncluded.length > 0}
      <section aria-label={`Not in this ${noun}`} class="flex flex-col gap-1">
        <h3 class="m-0 text-[13px] font-semibold text-text">Not in this {noun}</h3>
        <p class="m-0 text-[12px] text-text-2">
          Cortex adds these when it runs the agent. Add the call yourself to match.
        </p>
        <ul class="m-0 flex list-none flex-col gap-1 p-0 text-[12px]">
          {#each notIncluded as s (s.setting + s.call)}
            <li class="flex flex-wrap items-baseline gap-x-2">
              <span class="text-text">{s.setting}</span>
              <code class="font-mono text-[11px] text-io">{s.call}</code>
              {#if s.detail}<span class="text-text-2">{s.detail}</span>{/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  </div>

  {#snippet actions()}
    <Button size="sm" icon="copy" onclick={copy} disabled={code === ""}>Copy</Button>
    <Button size="sm" variant="primary" icon="download" onclick={download} disabled={code === ""}>Download <span class="inline-block max-w-[28ch] truncate align-bottom" use:tooltip={filename}>{filename}</span></Button>
  {/snippet}
</Overlay>
