<script lang="ts">
  /**
   * What the window lost before each call: items dropped, compacted, compressed or spilled, from the
   * per-call `changes` the framework records. One group per call, each linking to the call. Renders
   * nothing for traces that recorded none. Bounded: the first few groups, then "Show more".
   */
  import { CONTEXT_SECTION_LABELS } from "$lib/context-attribution.js";
  import { SECTION_KIND_TO_SLICE, type ContextChangeGroup, type RecordedContextChange } from "$lib/recorded-call-data.js";
  import { formatContextTokens as formatTokens } from "@reactive-agents/ui-core";

  interface Props {
    groups: readonly ContextChangeGroup[];
    onInspect: (call: { readonly id: number; readonly iteration: number }) => void;
  }
  const { groups, onInspect }: Props = $props();

  const VISIBLE = 4;
  let all = $state(false);
  const shown = $derived(all ? groups : groups.slice(0, VISIBLE));

  const VERB: Record<RecordedContextChange["change"], string> = { dropped: "dropped", compacted: "compacted", compressed: "compressed", spilled: "spilled to storage" };
  const slice = (kind: string): string => CONTEXT_SECTION_LABELS[SECTION_KIND_TO_SLICE[kind] ?? "other"].toLowerCase();
  const chars = (n: number): string => `${formatTokens(n)} chars`;
  const sizeOf = (c: RecordedContextChange): string =>
    c.charsBefore !== undefined ? (c.charsAfter !== undefined ? `${chars(c.charsBefore)} to ${chars(c.charsAfter)}` : chars(c.charsBefore)) : "";
  const label = (c: RecordedContextChange): string => `${VERB[c.change]} ${c.tool ? `${c.tool} result` : slice(c.section)}`;
</script>

{#if groups.length > 0}
  <section class="chg" data-testid="context-changes" aria-label="Context changes">
    <h4>Context changes</h4>
    <ol>
      {#each shown as g (g.callId)}
        <li>
          <p class="hd">
            Before call {g.position}, iteration {g.iteration}
            {#if g.charsFreed > 0}<span class="freed">freed {chars(g.charsFreed)}</span>{/if}
            <button type="button" class="lnk" onclick={() => onInspect({ id: g.callId, iteration: g.iteration })}>Inspect call</button>
          </p>
          <ul>
            {#each g.changes as c, i (i)}
              <li><span class="what">{label(c)}</span>{#if sizeOf(c)} <span class="size">{sizeOf(c)}</span>{/if}{#if c.ref} <code>{c.ref}</code>{/if}</li>
            {/each}
          </ul>
        </li>
      {/each}
    </ol>
    {#if groups.length > VISIBLE}
      <button type="button" class="lnk more" onclick={() => (all = !all)}>{all ? "Show fewer" : `Show ${groups.length - VISIBLE} more`}</button>
    {/if}
  </section>
{/if}

<style>
  .chg { display: grid; gap: 6px; min-width: 0; }
  h4 { margin: 0; font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); }
  ol, ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; }
  ul { gap: 2px; padding-left: 10px; border-left: 1px solid var(--cortex-line); }
  .hd { margin: 0 0 2px; display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .freed { color: var(--cortex-text-3); }
  li li { font-size: var(--cortex-t-xs); color: var(--cortex-text); overflow-wrap: anywhere; }
  .size { font-family: var(--cortex-font-data); color: var(--cortex-text-3); }
  code { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .lnk { margin-left: auto; padding: 0; border: 0; background: none; font: inherit; font-family: var(--cortex-font-ui); font-size: var(--cortex-t-xs); color: var(--cortex-accent); cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
  .more { margin-left: 0; justify-self: start; }
  .lnk:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 3px; }
</style>
