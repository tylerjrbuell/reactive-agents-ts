<script lang="ts">
  /**
   * The "save from this chat" part of the prompt editor: include the chat's configuration (on by
   * default, with a readable summary) and, when the chat has an active loop or goal, offer to save it
   * as how the prompt runs (off by default). It only reports the snapshot the choice builds
   * (`lib/prompt-snapshot.ts`); the host saves it with the prompt. The server never stores credentials.
   */
  import Switch from "$lib/components/kit/Switch.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import { buildSnapshot, configSummary, runAsSummary, snapshotableConfig, type CapturedRunAs, type PromptSnapshot } from "$lib/prompt-snapshot.js";

  interface Props {
    /** The open chat's stored config. */
    cfg: Record<string, unknown>;
    /** The chat's active loop and goal, when it has them. */
    captured: CapturedRunAs;
    /** The prompt text, to show what a loop or goal would run. */
    text: string;
    onchange: (snapshot: PromptSnapshot | null) => void;
  }
  const { cfg, captured, text, onchange }: Props = $props();

  let includeConfig = $state(true);
  let runAs = $state<"message" | "loop" | "goal">("message");

  const summary = $derived(configSummary(snapshotableConfig(cfg)));
  const runOptions = $derived([
    { value: "message", label: "A message (insert the text)" },
    ...(captured.loop ? [{ value: "loop", label: "A loop (this chat's active loop)" }] : []),
    ...(captured.goal ? [{ value: "goal", label: "A goal (this chat's active goal)" }] : []),
  ]);
  const runLine = $derived(runAsSummary(runAs === "loop" ? captured.loop : runAs === "goal" ? captured.goal : undefined, text));

  $effect(() => {
    onchange(buildSnapshot(cfg, { includeConfig, runAs }, captured));
  });
</script>

<section class="snap" aria-label="Chat snapshot">
  <Switch
    id="snap-config"
    label="Include chat configuration"
    hint="Using the prompt restores this chat's settings as they are now. Credentials are never saved."
    bind:checked={includeConfig}
  />
  {#if includeConfig}
    <ul class="sum">
      {#each summary as line (line)}<li>{line}</li>{/each}
      {#if summary.length === 0}<li>Nothing is configured beyond the defaults.</li>{/if}
    </ul>
  {/if}
  {#if runOptions.length > 1}
    <div class="run">
      <label for="snap-run">Using the prompt starts</label>
      <Select id="snap-run" value={runAs} options={runOptions} onchange={(v) => (runAs = v === "loop" || v === "goal" ? v : "message")} />
      {#if runLine}<p class="note">{runLine}. You confirm before it starts.</p>{/if}
    </div>
  {/if}
</section>

<style>
  .snap { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--cortex-line); border-radius: 12px; background: var(--cortex-surface-1); }
  .sum { margin: 0; padding-left: 18px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); display: grid; gap: 2px; }
  .run { display: grid; gap: 4px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .note { margin: 0; color: var(--cortex-text-2); }
</style>
