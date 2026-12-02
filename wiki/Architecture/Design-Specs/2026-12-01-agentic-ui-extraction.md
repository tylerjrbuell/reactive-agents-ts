---
type: design-spec
status: in-progress (P0 to P3 done 2026-12-01; P4 to P5 open)
created: 2026-12-01
tags: [cortex, ui-core, svelte, ui, extraction, builder-features]
---

# Agentic UI extraction: Cortex building blocks become ui-core and binding components

## Why

Cortex's UI holds a large amount of general agentic-app UI (composer and slash commands, durable-run control, resume and retry offers, approval and question cards, timelines, context charts, virtual list, tooltip, toasts, config forms). Any agentic app needs these. Per the standing rule "Cortex fixes are builder features", the general parts belong in the framework packages, customizable, and Cortex consumes them. Owner direction (2026-12-01): extract anything that generalizes, cleanly, as drop-in components.

## Findings (inventory, 2026-12-01)

- `packages/ui-core` (~10k lines) is the headless layer: protocol, state folds, formatters, headless voice. `packages/react` has hooks and headless components (`ApprovalGate`, `ChoiceCard`, `StepTimeline`, `CostMeter`, `AgentSurface`, `raStyles`). `packages/svelte` and `packages/vue` have stores and hooks only, no components, no styles.
- Cortex UI is ~69k lines. Cortex imports `@reactive-agents/ui-core` in 177 files and `@reactive-agents/svelte` in 2. So Cortex dogfoods ui-core heavily and the Svelte binding barely.
- Most candidate logic is already pure TypeScript view-models (resume-offer, run-stop, run-control-state, slash-command parse and filter, composer input rules, virtual-window, tooltip-placement, context-chart geometry, prompt variables, approval and question view-models, row builders).
- Theming base is good: ~60 CSS custom properties `--cortex-*` (rgb-triplet channels, light and dark sets). 259 files reference `cortex-`.
- Blockers seen repeatedly: `IconName` coupling, `CORTEX_SERVER_URL` and fetch inside "logic" modules, store imports inside components, `$app/environment`, `stores/settings` inside the tooltip action, test files importing Cortex fixtures.

## Decisions (proposed)

1. **Three layers.**
   - `ui-core`: headless, framework-free view-models and controllers. No DOM, no framework, no fetch, no store imports. Controllers take callbacks (`onSend`, `onResume`, `onApprove`).
   - `packages/svelte` (then react and vue, same block set): components built on ui-core view-models. React already has some; Svelte and Vue catch up block by block.
   - Cortex: thin adapters (store wiring, endpoints) plus Cortex-only content (command lists, quick-bar items, config sections).
2. **Customization strategy.** (a) CSS variables `--ra-*` with documented defaults and a `./styles.css` export; Cortex maps `--cortex-*` as aliases (no mass rename). (b) Svelte snippets for slots (`icon`, `header`, `actions`, `empty`, `row`) plus `class` passthrough; `data-ra-*` attribute hooks as in React. (c) Registries passed by props or context (slash commands, config sections, row renderers, icons), never globals. (d) Icons are plain string ids resolved through an icon registry, never a Cortex type.
3. **Build pipeline.** `packages/svelte` must ship `.svelte` components: add `svelte-package` (or an equivalent) with a `svelte` export condition, `sideEffects` for CSS, and `./styles.css`. tsup alone cannot compile `.svelte` or runes. Cortex reads `dist`, so every extraction step must leave `bunx turbo run build` green and Cortex consuming the package.
4. **Compatibility.** Cortex consumes each extracted block in the same change that extracts it (no dead library code). Public API additive; version stays lockstep. No behaviour change for Cortex.
5. **Markdown** ships as an optional subpath so ui-core stays dependency-free.

## Phases

- **P0 pipeline (one-time):** svelte-package build for `packages/svelte`, `--ra-*` variable file and `./styles.css`, an icon registry, `./testing` fixtures separated from Cortex. Proof: one trivial component consumed by Cortex.
- **P1 durable-run control:** move `run-stop`, `resume-offer`, `run-control-state`, `run-control-events` to ui-core; `ContinueStopped` and a `ControlButton` (pending text) to packages/svelte; Cortex `ChatContinueCard`, `ChatPauseButton` become adapters. Highest value, lowest coupling.
- **P2 primitives:** `virtual-window`, `tooltip-placement` to ui-core; `VirtualList`, `Tooltip` (enabled flag injected), `Toaster` plus its store to packages/svelte.
- **P3 composer:** generic slash-command registry, parser, filter, argument picker, composer input, mention trigger, queue and draft rules to ui-core; `Composer` and `SlashMenu` with slots to packages/svelte; Cortex keeps its command list as data.
- **P4 cards and charts:** approval and question cards, `ListField` and `ConfigSection` shell, context attribution and chart (after decoupling two trace-shape imports), row components, markdown subpath.
- **P5 parity:** React and Vue get the same blocks (React first, it already has some); conformance tests run the same view-model cases across bindings.

## Not extracted

Channel, beacon, MCP, memory-studio, gateway, settings, lab and run-store orchestration, `ChatPanel` and the other chat orchestrators, all `*-api.ts` modules. Only their presentational pieces extract.

## Risks

Icon coupling; tests inside component files that import Cortex fixtures; `$app/environment` in markdown; the tooltip's settings store; fetch inside loop-stop-resume and chat-approvals; the `--cortex-*` alias layer; Svelte runes in `.svelte.ts` files need the compiler in the package build.

## Acceptance

Per phase: `bun run repo verify` for ui-core, the binding package and Cortex; `bunx turbo run build` green; Cortex's UI test suite unchanged and green; the block has a ui-core unit suite plus one rendered-component test; docs page under `apps/docs` (ui integration) lists the block and its customization points.

## Open owner questions

1. Package home for Svelte components: `packages/svelte` (recommended, matches React) or a new `packages/svelte-ui`?
2. Order: P1 first (recommended), or P3 composer first because it is the most requested drop-in?
3. Vue parity: schedule after P5, or only on demand?

## Status notes (2026-12-01)

- **P0 done.** `packages/svelte` builds with `tsup` (root, unchanged) then `svelte-package -i src/components -o dist/components`. Components live on a `./components` subpath (condition `svelte`), not the package root, so the root stays importable by plain Node and Bun tests without a Svelte loader. `./styles.css` documents the `--ra-*` variables (light, `[data-ra-theme="dark"]` / `.dark`). Icons are string ids resolved by a registry prop or context (`setIconRegistry`). Cortex imports the stylesheet first and aliases each `--ra-*` to its `--cortex-*` token in `ui/src/app.css`. The package typechecks with `svelte-check` (tsc cannot read `.svelte`).
- **P1 done.** `run-stop`, `resume-offer`, `run-control-state`, `run-control-events`, `run-controls` (rules and ack reader) and the pure part of `loop-stop-resume` (now `resume-rules.ts`) moved to ui-core. `ContinueStopped` and `ControlButton` ship in `@reactive-agents/svelte/components`; Cortex's `ChatContinueCard`, `LoopStoppedRuns`, `ChatPauseButton` and `RunHeader` consume them. Left in Cortex: route clients and the `/durable` hint wording (`loop-stop-resume.ts`), the toast wording (`run-controls.ts`).
- **P2 done.** ui-core gained `virtual-window` (plus `scrollDeltaForIndex` and a `threshold` argument), `tooltip-placement` (plus `resolveTip`, `tipOpenDelay` and the delay constants) and `toast-queue` (list transitions plus `createToastQueue`, timers and ids injected, store-contract `subscribe`). `@reactive-agents/svelte/components` ships `VirtualList` (`scrollToIndex`), `Tooltip` and the `tooltip` action, `Toaster` with `createToaster` / `setToaster` / `getToaster`. Coupling removed: the tooltip's `stores/settings` import became an `enabled` flag (boolean or function) on the action and component; `$lib` imports, `IconName` (icons are string ids; `check-circle`, `alert-circle`, `alert`, `info`, `bolt`, `x` joined the default registry) and the toast store's Cortex-only bottom offset (now a `bottom` prop) are gone from the blocks. New tokens in `styles.css`: `--ra-surface-pop`, `--ra-shadow-pop` (light and dark), `--ra-z-toast`, `--ra-z-tooltip`; the bubble styles are the global `.ra-tip` rules in the same file. Cortex keeps `actions/tooltip.ts`, `components/Tooltip.svelte`, `components/ToastContainer.svelte` and `stores/toast-store.ts` as adapters (settings switch, `toastKeepClear` offset). Left in Cortex: `toast-clearance.ts` (bar registration). One visible change: a toast's dismiss button has no tooltip of its own.
- **P3 done.** ui-core gained `src/composer/`: `slash-commands` (generic `SlashCommand`, `parseSlash`, `matchCommands`, `resolveCommand`, `commandWantsArg`, `commandInsertText`, `choiceMatches`, `createSlashRegistry`), `composer-keys` (`composerKeyAction`: IME, Enter, Shift+Enter, Tab, Arrow, Escape), `slash-menu` (`SlashMenuItem`, `keepsMenuOpen`, `moveMenuIndex`, `menuOptionId`, `menuRowIcon`, `menuFooterHint`), `mention-trigger` (moved, now takes a marker so `#` works), `queue` and `draft` (moved from Cortex's `chat-queue`, `chat-draft`) and `create-composer` (a callback controller: `onSend`, `onCommand`, `onStop`, queue on run end, menu rows, key handling). `@reactive-agents/svelte/components` ships `Composer` (two modes: drop-in with a controller, or controlled from the host's own state, as Cortex does; `leading`, `attachments`, `banner`, `belowField`, `footerStart`, `hint`, `actions`, `trailing`, `emptyMenu` snippets, `labels`, `tooltipEnabled`) and `SlashMenu` (`row`, `empty` snippets, Back header, `keepSelector`). Icons stay string ids; `send`, `steps`, `back`, `square` and `check-square` joined the default registry. New tokens (theme independent, so no dark set): `--ra-composer-width`, `--ra-radius-panel`, `--ra-z-menu`, `--ra-text-md`, `--ra-text-2xs`, `--ra-lh-read`. Coupling removed: `IconName` (the menu row type is generic over its icon string), the `$lib` imports in the queued row and slash menu, the Cortex-only outside-press selectors (now a `keepSelector` prop), the fixed column width (`--ra-composer-width`, aliased to `--cortex-chat-col`). Cortex: `ChatComposer.svelte` and `ChatSlashMenu.svelte` are adapters, `ChatQueuedRow.svelte` and the generic parse, rank, key and queue code are deleted, `chat-commands.ts` is the command list bound to the registry; `ChatPanel.svelte` shrank 886 to 865 lines (its key handler and send-button handler became three small callbacks). Left in Cortex: `routeComposerInput` and the inline skill-token grammar (`chat-inline-commands.ts`, `chat-composer-input.ts`: they depend on the agent's skill list), the quick-bar chip stash (`chat-menu.ts`), the row builders (`chat-menu-items.ts`), `submitRoute` and the live-config command set (`chat-live-config.ts`). One a11y gain, no other visible change: the input now points `aria-activedescendant` at the highlighted menu row.
- Small wording change: the crash headline reads "the app or the machine stopped" instead of naming Cortex.
