<script lang="ts">
  /**
   * The tool schemas one call shipped, from the recorded manifest: per-tool wire size as a bar,
   * a "schema changed" marker against the previous call, and each full schema body behind a
   * disclosure (bounded, resolved across calls by `readRecordedCallData`). A tool whose body was
   * never recorded says so instead of showing an empty block.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import BoundedText from "$lib/components/BoundedText.svelte";
  import type { RecordedToolSchemas } from "$lib/recorded-call-data.js";

  interface Props { schemas: RecordedToolSchemas }
  const { schemas }: Props = $props();

  const widest = $derived(Math.max(1, ...schemas.tools.map((t) => t.wireChars)));
  const body = (schema: unknown): string => {
    try {
      return JSON.stringify(schema, null, 2) ?? "";
    } catch {
      return String(schema);
    }
  };
</script>

<div class="ts" data-testid="tool-schemas">
  <p class="top">
    <span class="meta">{schemas.tools.length} {schemas.tools.length === 1 ? "schema" : "schemas"}, {schemas.totalChars.toLocaleString()} chars as sent</span>
    <Badge tone="ok" data>recorded</Badge>
    {#if schemas.changedSinceLast === true}<span data-testid="schema-changed"><Badge tone="warn">schema changed since the previous call</Badge></span>{/if}
  </p>
  <ul>
    {#each schemas.tools as t (t.name)}
      <li>
        <details>
          <summary>
            <code class="nm">{t.name}</code>
            <span class="bar" aria-hidden="true"><span style:width="{Math.max(2, Math.round((t.wireChars / widest) * 100))}%"></span></span>
            <span class="sz">{t.wireChars.toLocaleString()} chars</span>
          </summary>
          {#if t.hasBody}
            <BoundedText text={body(t.schema)} preview={1200} maxHeight="12rem" />
          {:else}
            <p class="meta">The full schema was not recorded for this call (the trace may start after it was first sent).</p>
          {/if}
        </details>
      </li>
    {/each}
  </ul>
</div>

<style>
  .ts { display: grid; gap: 6px; min-width: 0; }
  .top { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
  .meta { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); overflow-wrap: anywhere; }
  ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 2px; }
  summary { display: grid; grid-template-columns: minmax(7rem, max-content) minmax(0, 1fr) max-content; align-items: center; gap: 8px; padding: 3px 4px; border-radius: 6px; cursor: pointer; font-size: var(--cortex-t-xs); }
  summary:hover { background: var(--cortex-surface-2); }
  summary:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 1px; }
  .nm { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text); overflow-wrap: anywhere; }
  .bar { height: 6px; border-radius: 3px; background: var(--cortex-surface-3); overflow: hidden; }
  .bar > span { display: block; height: 100%; background: var(--cortex-text-3); border-radius: 3px; }
  .sz { font-family: var(--cortex-font-data); color: var(--cortex-text-2); }
  details > :global(*:not(summary)) { margin: 4px 0 6px 4px; }
</style>
