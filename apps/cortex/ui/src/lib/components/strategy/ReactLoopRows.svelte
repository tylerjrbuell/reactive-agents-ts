<script lang="ts">
  /**
   * The ReAct loop of a reactive turn, one block per iteration in the phase rows' language: the
   * thought (muted), then each action (tool and compact arguments) with the one-line observation it
   * returned. The current iteration is marked while the turn runs. Observations are summaries: the
   * tool-run group above holds the full arguments and output, so nothing is repeated here.
   */
  import type { ReactLoop } from "@reactive-agents/ui-core";
  import Icon from "../kit/Icon.svelte";
  import { tooltip } from "../../actions/tooltip.js";
  import { splitToolName } from "../../tool-result-display.js";
  import { formatSpawnLoopObservation } from "../../spawn-agent-pill.js";

  interface Props {
    loop: ReactLoop;
  }
  const { loop }: Props = $props();

  const ICON = { running: "retry", done: "check-circle", failed: "alert-circle", warn: "alert-circle" } as const;
  const WORD = { running: "running", done: "done", failed: "failed", warn: "non-zero exit" } as const;
  const fmtMs = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);
  const serverOf = (name: string): string | undefined => splitToolName(name).server;
</script>

<ol class="loop">
  {#each loop.rows as r (r.iteration)}
    <li class="iter" class:current={r.current} data-testid="loop-iteration" aria-current={r.current ? "step" : undefined}>
      <span class="num" aria-hidden="true">{r.n}</span>
      <span class="main">
        {#if r.thought}<span class="thought" data-testid="loop-thought">{r.thought}</span>{/if}
        {#each r.actions as a (a.id)}
          {@const badExit = a.status !== "running" && a.exitCode ? `exit ${a.exitCode}` : undefined}
          {@const visualStatus = a.status === "done" && badExit ? "warn" : a.status}
          <span class="action" data-status={visualStatus} data-testid="loop-action">
            <span class="ico" role="img" aria-label={badExit ?? WORD[visualStatus]}><Icon name={ICON[visualStatus]} size="sm" /></span>
            <span class="call">
              <span class="name">{#if serverOf(a.name)}<span class="server">{serverOf(a.name)}/</span>{/if}<span class="tool">{a.shortName}</span></span>
              {#if badExit}<span class="exit-badge" data-testid="shell-exit-badge">{badExit}</span>{/if}
              {#if a.args}<span class="args" use:tooltip={a.args}>{a.args}</span>{/if}
              {#if a.durationMs !== undefined && a.status !== "running"}<span class="dur">{fmtMs(a.durationMs)}</span>{/if}
            </span>
          </span>
          {#if a.observation}
            {@const spawnObs = formatSpawnLoopObservation(a.name, a.observation)}
            {#if spawnObs}
              <span class="obs obs-spawn" data-status={visualStatus} data-testid="loop-observation">
                <span>{spawnObs.summary}</span>
                <details class="obs-details">
                  <summary>Details</summary>
                  <code class="obs-raw">{spawnObs.rawJson}</code>
                </details>
              </span>
            {:else}
              <span class="obs" data-status={visualStatus} data-testid="loop-observation">{a.observation}</span>
            {/if}
          {/if}
        {/each}
        {#if r.actions.length === 0 && !r.thought}<span class="thought">Thinking</span>{/if}
      </span>
    </li>
  {/each}
</ol>

<style>
  .loop { margin: 0; padding: 0; list-style: none; }
  .iter { display: flex; align-items: flex-start; gap: 6px; padding: 2px 4px; line-height: var(--cortex-lh-ui); }
  .iter.current { background: var(--cortex-accent-tint); border-radius: var(--cortex-r-chip); }
  .num { flex: none; min-width: 14px; color: var(--cortex-text-3); font-family: var(--cortex-font-data); font-variant-numeric: tabular-nums; }
  .iter.current .num { color: var(--cortex-accent); }
  .main { display: grid; min-width: 0; gap: 1px; }
  .thought { color: var(--cortex-text-3); overflow-wrap: anywhere; }
  .action { display: flex; align-items: flex-start; gap: 5px; color: var(--cortex-text); }
  .ico { display: inline-flex; flex: none; padding-top: 1px; color: var(--cortex-text-3); }
  .action[data-status="done"] .ico { color: var(--cortex-ok); }
  .action[data-status="warn"] .ico { color: var(--cortex-warn); }
  .action[data-status="running"] .ico { color: var(--cortex-accent); }
  .action[data-status="failed"] .ico { color: var(--cortex-bad); }
  .exit-badge {
    display: inline-flex;
    align-items: center;
    padding: 0 6px;
    height: 18px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-warn-tint);
    color: var(--cortex-warn);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .call { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 8px; min-width: 0; overflow-wrap: anywhere; }
  .tool, .server { font-family: var(--cortex-font-data); }
  .server { color: var(--cortex-text-3); }
  .args, .dur { color: var(--cortex-text-3); font-family: var(--cortex-font-data); }
  .args { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dur { margin-left: auto; font-variant-numeric: tabular-nums; }
  .obs { padding-left: 19px; color: var(--cortex-text-2); overflow-wrap: anywhere; }
  .obs[data-status="failed"] { color: var(--cortex-bad); }
  .obs-spawn { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 6px; }
  .obs-details { display: inline; color: var(--cortex-text-3); }
  .obs-details summary { display: inline; cursor: pointer; font-size: var(--cortex-t-2xs); list-style: none; text-decoration: underline; text-underline-offset: 2px; }
  .obs-details summary::-webkit-details-marker { display: none; }
  .obs-raw { display: block; margin-top: 3px; padding: 4px 6px; border-radius: var(--cortex-r-chip); background: var(--cortex-surface-2); font-family: var(--cortex-font-data); font-size: 11px; color: var(--cortex-text-2); overflow-wrap: anywhere; }
</style>
