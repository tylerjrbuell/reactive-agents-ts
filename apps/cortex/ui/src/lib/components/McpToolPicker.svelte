<script lang="ts" generics="T extends McpSelectionCfg">
  /**
   * The one MCP tool picker: saved servers, each collapsible, with a searchable per-tool checklist,
   * "select all / none in view" and a count ("3 of 77"). Shared by the Builder and chat Tools section
   * (`McpServerAttach`) and by the toolset and prompt editors (`PromptToolsField`). It writes `tools`
   * and `mcpServerIds` only, in the model `lib/tool-selection.ts` defines (server attached = every
   * tool, `server/tool` names = just those), so no config path is added. Rules: `lib/mcp-tool-picker.ts`.
   * Rows render lazily (a page at a time) so a 77-tool server stays light.
   */
  import { untrack } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Tooltip from "$lib/components/Tooltip.svelte";
  import { attachRow, type AttachServer } from "$lib/mcp-attach.js";
  import { pickerCount, pickerRows, setToolsSelected } from "$lib/mcp-tool-picker.js";
  import { toggleMcpServerAttached, toggleMcpTool, type McpSelectionCfg } from "$lib/tool-selection.js";

  interface Props {
    /** The selection being edited; only `tools` and `mcpServerIds` are written. */
    value: T;
    servers: readonly AttachServer[];
    onRefresh?: () => void | Promise<void>;
    /** DOM id prefix, so a page with two pickers stays valid. */
    id?: string;
    /** Start with this search text (tests, deep links). */
    initialQuery?: string;
  }
  let { value = $bindable(), servers, onRefresh, id = "mtp", initialQuery = "" }: Props = $props();

  const PAGE = 30;
  let query = $state(untrack(() => initialQuery));
  let open = $state<Record<string, boolean>>({});
  let shown = $state<Record<string, number>>({});

  const asServer = (srv: AttachServer) => ({ serverId: srv.serverId, tools: srv.tools.map((t) => t.toolName) });
  const isOpen = (srv: AttachServer, mode: string) => open[srv.serverId] ?? (mode !== "off" || query.trim() !== "");
  const apply = (next: { tools: string[]; mcpServerIds: string[] }) => (value = { ...value, ...next });
</script>

<div class="mtp" data-testid="mcp-attach">
  <div class="mtp-h">
    <span class="mtp-title">MCP servers</span>
    {#if servers.length > 0}
      <input
        class="mtp-search"
        type="search"
        placeholder="Search tools"
        aria-label="Search MCP tools"
        bind:value={query}
      />
    {/if}
    {#if onRefresh}<Button size="sm" variant="ghost" icon="retry" onclick={() => onRefresh()}>Refresh list</Button>{/if}
  </div>

  {#if servers.length === 0}
    <p class="mtp-hint">No MCP servers saved. Add one in Lab > Tools > Servers.</p>
  {:else}
    {#each servers as srv (srv.serverId)}
      {@const row = attachRow(value, srv)}
      {@const rows = pickerRows(value, srv, query)}
      {@const expanded = isOpen(srv, row.mode)}
      {@const limit = shown[srv.serverId] ?? PAGE}
      {#if query.trim() === "" || rows.length > 0}
        <div class="mtp-card" class:dim={row.disabled} data-server={srv.serverId}>
          <div class="mtp-row">
            <button
              type="button"
              class="mtp-caret"
              aria-expanded={expanded}
              aria-controls="{id}-{srv.serverId}"
              aria-label="{expanded ? 'Collapse' : 'Expand'} {srv.name} tools"
              onclick={() => (open = { ...open, [srv.serverId]: !expanded })}
            >{expanded ? "▾" : "▸"}</button>
            <Tooltip text={row.nameTip}>
              <button type="button" class="mtp-name" aria-pressed={row.mode !== "off"} disabled={!row.canToggle} onclick={() => apply(toggleMcpServerAttached(value, asServer(srv)))}>{srv.name}</button>
            </Tooltip>
            {#if row.disabled}<Badge tone="neutral">Disabled</Badge>{/if}
            <span class="mtp-count" data-testid="mcp-count">{pickerCount(value, srv)}</span>
          </div>
          {#if row.note}<p class="mtp-hint">{row.note}</p>{/if}
          {#if expanded && srv.tools.length > 0}
            <div id="{id}-{srv.serverId}" class="mtp-body">
              <div class="mtp-bulk">
                <Button size="sm" variant="ghost" disabled={row.disabled && row.mode === "off"} onclick={() => apply(setToolsSelected(value, asServer(srv), rows.map((r) => r.toolName), true))}>Select all in view</Button>
                <Button size="sm" variant="ghost" onclick={() => apply(setToolsSelected(value, asServer(srv), rows.map((r) => r.toolName), false))}>Clear in view</Button>
                <span class="mtp-hint">{rows.length} shown</span>
              </div>
              <ul class="mtp-list">
                {#each rows.slice(0, limit) as r (r.toolName)}
                  <li>
                    <label class="mtp-tool">
                      <input
                        type="checkbox"
                        checked={r.on}
                        disabled={row.disabled && row.mode === "off"}
                        onchange={() => apply(toggleMcpTool(value, asServer(srv), r.toolName))}
                      />
                      <span class="mtp-tname">{r.bare}</span>
                      {#if r.readOnly}<span class="mtp-ro">read-only</span>{/if}
                      {#if r.description}<span class="mtp-desc">{r.description}</span>{/if}
                    </label>
                  </li>
                {/each}
              </ul>
              {#if rows.length > limit}
                <Button size="sm" variant="ghost" onclick={() => (shown = { ...shown, [srv.serverId]: limit + PAGE })}>Show {Math.min(PAGE, rows.length - limit)} more</Button>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    {/each}
  {/if}
</div>

<style>
  .mtp { display: grid; gap: 8px; }
  .mtp-h { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .mtp-title { font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); margin-right: auto; }
  .mtp-search { height: 28px; min-width: 160px; padding: 0 8px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); color: var(--cortex-text); font-size: var(--cortex-t-xs); }
  .mtp-search:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; }
  .mtp-card { display: grid; gap: 6px; padding: 10px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); }
  .mtp-card.dim { opacity: 0.7; }
  .mtp-row { display: flex; align-items: center; gap: 8px; }
  .mtp-caret { width: 20px; padding: 0; border: 0; background: none; color: var(--cortex-text-3); cursor: pointer; }
  .mtp-name { padding: 0; border: 0; background: none; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2); cursor: pointer; }
  .mtp-name[aria-pressed="true"] { color: var(--cortex-accent); font-weight: 600; }
  .mtp-name:disabled { cursor: not-allowed; }
  .mtp-name:focus-visible, .mtp-caret:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px; }
  .mtp-count { margin-left: auto; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .mtp-hint { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); line-height: var(--cortex-lh-ui); }
  .mtp-body { display: grid; gap: 6px; }
  .mtp-bulk { display: flex; align-items: center; gap: 4px; }
  .mtp-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; max-height: 280px; overflow: auto; }
  .mtp-tool { display: grid; grid-template-columns: auto auto 1fr; align-items: baseline; gap: 4px 8px; padding: 3px 4px; border-radius: 4px; cursor: pointer; }
  .mtp-tool:hover { background: var(--cortex-surface-2); }
  .mtp-tool:focus-within { outline: 2px solid var(--cortex-focus); outline-offset: 0; }
  .mtp-tname { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text); }
  .mtp-ro { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .mtp-desc { grid-column: 2 / -1; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
