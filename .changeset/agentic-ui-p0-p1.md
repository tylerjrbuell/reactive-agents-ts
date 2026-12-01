---
"@reactive-agents/ui-core": patch
"@reactive-agents/svelte": patch
"@reactive-agents/cortex": patch
---

Drop-in Svelte blocks for durable-run control. `@reactive-agents/ui-core` now holds the headless rules for pausing, stopping and continuing a run: stop wording (`stopKindChip`, `stopHeadline`, `stopFacts`), what each stop offers (`resumeOfferOf`), the Continue decision and request body (`continueTarget`, `continueBody`), the pending state of Pause, Stop and Terminate (`beginControl`, `controlDisabled`, `applyControlEvent`) and the `RunControlRequested` / `RunControlApplied` reader. `@reactive-agents/svelte` ships its first components under a new `./components` subpath, built with `svelte-package`: `ContinueStopped` (the stop card with Resume, Continue, Retry and Adjust) and `ControlButton` (Pause, Stop and Terminate with "Pausing…" / "Stopping…" / "Terminating…" and a disabled repeat click). Theme them with the documented `--ra-*` variables in `@reactive-agents/svelte/styles.css`, swap parts with snippets, and map icon ids through an icon registry. The package root stays plain TypeScript and its exports are unchanged. Cortex now draws its chat stop card, chat Pause button and run header controls with these blocks (its `--cortex-*` tokens are aliased to `--ra-*`), so behaviour is unchanged.
