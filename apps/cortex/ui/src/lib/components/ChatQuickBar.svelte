<script lang="ts">
  /**
   * Chat quick bar: skills queued for the next message, the model chip, one chip per
   * setting changed from its default (`composerBar`, `chat-composer-bar.ts`), and a
   * Config button. Config opens the composer's one command surface (the same list that
   * typing `/` opens, `config-menu-nav.ts`) through `onPick("/")`; clicking it again
   * closes it. The surface itself is `ChatSlashMenu`, anchored to the composer.
   */
  import Chip from "$lib/components/kit/Chip.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Icon from "$lib/components/kit/Icon.svelte";
  import type { QuickBarChip } from "$lib/chat-quickbar-chips.js";
  import { toolsOn } from "$lib/chat-quickbar.js";
  import StrategyConflictLive from "$lib/components/strategy/StrategyConflictLive.svelte";
  import ToolPosturePicker from "$lib/components/ToolPosturePicker.svelte";
  import { type ToolPosture } from "$lib/tool-posture.js";
  import { chatAddedToolCount, resolveChatDisplayPosture } from "$lib/effective-policy.js";
  import { getDefaultToolPosture } from "$lib/stores/settings.js";
  import { selectedTools } from "$lib/chat-quickbar.js";

  interface Props {
    queuedSkills: string[];
    chips: readonly QuickBarChip[];
    /** Changed settings that did not fit on the bar (they are in the command list). */
    hidden?: number;
    /** Show the Config button (a provider is chosen, so there is something to configure). */
    config?: boolean;
    /** The command surface is showing. */
    open?: boolean;
    onRemoveSkill: (name: string) => void;
    onPick: (cmd: string) => void;
    /** The session's config: a strategy that cannot run behind its approval gate is flagged before a send is refused. */
    cfg?: Record<string, unknown>;
    /** Apply a one-click resolution of that conflict (a config patch, named for the toast). */
    onPatch?: (what: string, patch: Record<string, unknown>) => void;
  }
  let { queuedSkills, chips, hidden = 0, config = false, open = false, onRemoveSkill, onPick, cfg = {}, onPatch }: Props = $props();
  const activePosture: ToolPosture = $derived(resolveChatDisplayPosture(cfg, getDefaultToolPosture()));
  const explicitToolCount = $derived(selectedTools(cfg).length);
  function setPosture(next: ToolPosture): void {
    onPatch?.("Tool posture", {
      toolPosture: next,
      ...(next !== "explicit" ? { enableTools: true } : {}),
    });
  }
</script>

<!-- data-slash-menu-keep: a chip click switches pickers itself, so the slash menu's click-outside ignores the bar. -->
<div data-slash-menu-keep class="quick" role="toolbar" aria-label="Chat settings">
  <StrategyConflictLive {cfg} toolsEnabled={toolsOn(cfg)} onResolve={(r) => onPatch?.(r.label, { ...r.patch })} />
  {#if config}
    <ToolPosturePicker
      variant="compact"
      value={activePosture}
      explicitCount={explicitToolCount}
      addedCount={chatAddedToolCount(cfg)}
      onchange={setPosture}
      onPickExplicitTools={() => onPick("/tools ")}
      testId="chat-tool-posture"
    />
  {/if}
  {#each queuedSkills as name (name)}
    <button type="button" class="skill" use:tooltip={"Active for your next message only. Click to remove."} aria-label="Remove {name} from the next message" onclick={() => onRemoveSkill(name)}>
      <Icon name="bolt" size="sm" /><span class="txt">{name}</span><Icon name="x" size="sm" />
    </button>
  {/each}
  {#each chips as chip (chip.cmd)}
    {#if chip.segments}
      <span class="combo" role="group" aria-label={chip.title} data-testid="provider-model-chip">
        <Icon name={chip.icon} size="sm" />
        {#each chip.segments as seg, i (seg.cmd)}
          {#if i > 0}<span class="dot" aria-hidden="true">·</span>{/if}
          <button type="button" class="seg" use:tooltip={seg.title} data-cmd={seg.cmd} onclick={() => onPick(seg.cmd)}><span class="txt">{seg.text}</span></button>
        {/each}
      </span>
    {:else}
    <Chip icon={chip.icon} on={chip.on === true} title={chip.title ?? chip.text} class="quick-chip" onclick={() => onPick(chip.cmd)}><span class="txt">{chip.text}</span></Chip>
    {/if}
  {/each}
  {#if config}
    <button type="button" class="config" class:open aria-haspopup="listbox" aria-expanded={open} onclick={() => onPick("/")} use:tooltip={"Every chat setting and command: the same list as typing /"}>
      <Icon name="settings" size="sm" />Config{#if hidden > 0}<span class="more">+{hidden}</span>{/if}
    </button>
  {/if}
</div>

<style>
  /* Graceful multi-row wrap so pills (workspace, shell, Config) never clip off the right edge at 1280px–1440px. */
  .quick { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 3px; padding: 6px 10px 0; min-width: 0; max-width: 100%; overflow: visible; }
  .quick :global(.quick-chip) { max-width: min(14rem, 100%); min-width: 0; flex: 0 1 auto; overflow: hidden; }
  /* provider · model: whisper-quiet chip; never wraps onto 2 lines or squeezes provider to "ol...". */
  .combo { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 2px; height: 22px; padding: 0 3px 0 5px; max-width: 100%; min-width: 0; border-radius: var(--cortex-r-chip); background: transparent; color: var(--cortex-text-3); font-size: var(--cortex-t-2xs); white-space: nowrap; transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease; }
  .combo:hover { background: var(--cortex-surface-2); color: var(--cortex-text-2); }
  .seg { display: inline-flex; flex-shrink: 0; min-width: 0; height: 20px; align-items: center; padding: 0 4px; border: 0; border-radius: 4px; background: transparent; color: inherit; font: inherit; white-space: nowrap; cursor: pointer; }
  .seg:hover { background: var(--cortex-surface-3); color: var(--cortex-text); }
  .seg:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 1px; }
  .seg:last-child { max-width: 180px; }
  .dot { color: var(--cortex-text-3); flex-shrink: 0; }
  .txt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .skill {
    display: inline-flex;
    flex: 0 1 auto;
    max-width: min(12rem, 100%);
    min-width: 0;
    align-items: center;
    gap: 5px;
    height: 22px;
    padding: 0 7px;
    border: 0;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-accent-tint);
    color: var(--cortex-accent);
    font: inherit;
    font-size: var(--cortex-t-2xs);
    white-space: nowrap;
    overflow: hidden;
    cursor: pointer;
  }
  .config {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: 4px;
    height: 22px;
    padding: 0 6px;
    margin-left: auto;
    border: 1px solid transparent;
    border-radius: var(--cortex-r-chip);
    background: transparent;
    color: var(--cortex-text-3);
    font: inherit;
    font-size: var(--cortex-t-2xs);
    white-space: nowrap;
    cursor: pointer;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .config:hover, .config.open { background: var(--cortex-surface-2); color: var(--cortex-text); }
  .config:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; }
  .more { font-family: var(--cortex-font-data); color: var(--cortex-accent); }
</style>
