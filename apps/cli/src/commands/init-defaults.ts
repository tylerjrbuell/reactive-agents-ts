import type { TemplateName } from "create-reactive-agent";

/**
 * The engine's non-interactive default template (mirrors
 * `packages/create-reactive-agent/src/cli.ts`, which falls back to "minimal"
 * when it does not prompt). rax init stays non-interactive, so it adopts the
 * same default. No compat aliases for the old `standard`/`full` names: rax
 * init is pre-1.0 and a second name-mapping surface would re-fork the truth.
 */
export const DEFAULT_TEMPLATE: TemplateName = "minimal";
