---
title: Composer, Lists, Cards and Toasts
stability: unstable
description: >-
  Headless rules in @reactive-agents/ui-core and drop-in Svelte 5 components for
  the chat composer and slash menu, windowed lists, tooltips, toasts, approval
  and question cards and the config form shell, with props, snippets,
  data-ra-* hooks and --ra-* tokens.
sidebar:
  order: 16
topic: web-ui
related:
  - features/agentic-ui-core
  - guides/web-integration
---

These UI blocks follow the same split as the rest of [Agentic UI Core](/features/agentic-ui-core/): headless rules in `@reactive-agents/ui-core`, thin Svelte 5 components in `@reactive-agents/svelte/components`. They share `@reactive-agents/svelte/styles.css`, the `--ra-*` variables, string icon ids and the `icons` registry with `ContinueStopped` and `ControlButton`. The same blocks ship for [React](/features/agentic-ui-react-blocks/) and [Vue](/features/agentic-ui-vue-blocks/). The chat composer and slash menu come first, then windowed lists, tooltips and toasts, then approval and question cards and the config form shell.

## Composer and slash menu

`Composer` is a chat input: a textarea, a send button that turns into queue or stop during a run, a strip for the message queued behind the run, an optional slash menu, file drop and paste, and a highlight layer. `SlashMenu` is the keyboard-driven listbox above it. Neither makes a request or owns app state; `createComposer` from `ui-core` holds the rules.

### Headless rules (`ui-core`)

| Rule | What it gives you |
|---|---|
| `createSlashRegistry(commands)` | Binds a command list to `parse`, `match`, `resolve` and `find` |
| `parseSlash(input)` | `{ query, arg, hasArg }` for a single line that starts with `/` and a word of letters and dashes; otherwise `null`, so `/usr/bin/env` is an ordinary message |
| `matchCommands(commands, query)` | Commands for the typed word: exact name, then prefix, then substring, each in list order |
| `resolveCommand`, `choiceMatches` | The command a parsed input names; a case-insensitive "does any part contain the query" test for picker rows |
| `commandWantsArg(command)`, `commandInsertText(command)` | True when the command has a `picker` or an argument hint starting with `<` or `"`; the text a menu pick puts in the input (`/name`, plus a space when it waits for an argument) |
| `composerKeyAction(event, { menuOpen, enterSends?, hasQueued })` | One decision per key: `ignore` (IME composing), `menu-move`, `menu-pick` (`via` `"tab"` or `"enter"`), `menu-close`, `clear-queued`, `submit` or `none`. `composerKeyHandled(action)` says whether to call `preventDefault` |
| `queueMessage(queued, text)`, `queuePreview(queued, max?)` | Park a message typed during a run (a second one is appended on a new line); one line for the queued strip |
| `queuedAfterRun({ wasSending, sending, queued, aborted })`, `lastRunFailed(turns)` | `send` only when the run ended normally; stop or failure keeps the message queued. `lastRunFailed` catches a run that ended with `success: false` and no stream error |
| `composerAction({ sending, hasText, configCommand? })` | What the send button does: `send`, `queue` or `stop` |
| `replaceDraft(current, next, chipCmd?)`, `restoreDraft(current, stash)` | Put text in the input without silently losing a draft; returns the new text and the displaced draft for a Restore action |
| `mentionTrigger(text, caret, marker?)`, `removeMention` | The partial `@query` (or `#query`) at the caret that opens a picker; `a@b.com` is not a trigger |
| `SlashMenuItem`, `keepsMenuOpen`, `moveMenuIndex`, `clampMenuIndex`, `startsGroup`, `menuRowIcon`, `menuOptionId`, `menuFooterHint` | Menu rows and their small rules (wrapping highlight, group titles, check icons, the `aria-activedescendant` row id) |

A `SlashCommand` is `{ name, summary, icon?, arg?, needsTurns?, picker? }`. A `SlashMenuItem` is `{ key, icon, label, run, hint?, detail?, active?, badge?, multi?, group?, disabled?, complete? }`.

### `createComposer`

`createComposer({ commands, onSend, onCommand?, onStop?, onUnknownCommand?, runsDuringRun?, menuItems?, initialText? })` returns a framework-free controller. `commands` is a list or a registry; with none there is no slash menu.

- State: `getState()` returns `{ text, caret, sending, queued, menuIndex, menuDismissed }`; `subscribe(fn)` follows the store contract.
- Input: `setText(text, caret?)`, `setCaret`, `keydown(event)` (returns `{ action, handled }` and has already done the work), `submit()`, `stop()`, `sendAction()`.
- Run lifecycle: `setSending(true)` when a run starts, `setSending(false)` when it ends. Pass `setSending(false, true)` when the run was stopped or failed. A message typed during a run is queued and sent when it ends normally; `sendQueuedNow()` and `clearQueued()` act on it. A command named by `runsDuringRun` runs at once instead of queueing.
- Menu: `menu()` returns `{ open, items, index, slash }`; `hover(i)`, `choose(i)` and `dismissMenu()` drive it. By default the rows are the matching commands, and choosing one runs it or completes it when it waits for an argument. `menuItems(ctx)` replaces the rows, for a second-level picker such as `/model <partial>`.

### Drop-in mode

```svelte
<script lang="ts">
  import "@reactive-agents/svelte/styles.css";
  import { createComposer, type SlashCommand } from "@reactive-agents/ui-core";
  import { Composer } from "@reactive-agents/svelte/components";

  const commands: SlashCommand[] = [
    { name: "clear", summary: "Start a new chat" },
    { name: "model", summary: "Switch model", arg: "<name>" },
  ];

  let running = $state(false);

  const composer = createComposer({
    commands,
    onSend: (text) => startRun(text),
    onCommand: (command, arg) => runCommand(command.name, arg),
    onStop: () => stopRun(),
  });

  // Tell the controller when a run starts and ends.
  $effect(() => composer.setSending(running));
</script>

<Composer {composer} />
```

`startRun`, `runCommand` and `stopRun` are your own functions. When a run is stopped or fails, call `composer.setSending(false, true)` so the queued message stays queued instead of going out.

### Controlled mode

Keep the state yourself when the app already has it. Bind `value`, pass `sending`, `queued` and (with a menu) `menuOpen`, `menuIndex` and `menuItems`, and handle the callbacks.

```svelte
<script lang="ts">
  import { queueMessage } from "@reactive-agents/ui-core";
  import { Composer } from "@reactive-agents/svelte/components";

  let value = $state("");
  let sending = $state(false);
  let queued = $state<string | null>(null);

  function onSubmit() {
    const text = value.trim();
    if (text === "") return;
    value = "";
    if (sending) queued = queueMessage(queued, text);
    else startRun(text);
  }
</script>

<Composer
  bind:value
  {sending}
  {queued}
  {onSubmit}
  onStop={() => stopRun()}
  onClearQueued={() => (queued = null)}
  onSendQueuedNow={() => {
    if (queued !== null) startRun(queued);
    queued = null;
  }}
/>
```

With a menu in controlled mode, also pass `onMenuMove(delta)`, `onMenuPick(via)`, `onMenuClose()`, `onMenuHover(index)` and `onMenuDismiss()`; Enter sends even with the menu open when `enterSends` is true. Without `menuItems` you can render a `SlashMenu` yourself and pass its `menuId` so the input's `aria-activedescendant` points at the right row.

### `Composer`

- Props: `composer` (drop-in), `value` and `caret` (bindable), `inputEl` (bindable textarea), `sending`, `queued`, `sendAction`, `busy` and `busyText` (a stop in flight: the send button is inert), `sendLabel`, `menuOpen`, `menuIndex`, `enterSends`, `menuItems`, `menuHeader` (a Back row), `menuId`, `menuKeepSelector`, `highlights` (pieces `{ text, mark }` drawn behind the text; they must concatenate to `value`), `describedBy`, `commandHint`, `onFiles` (files dropped or pasted), `onShortcut` (runs first on every key; return `true` to claim it), `tooltipEnabled`, `labels`, `rows` (default 3), `icons`, `class` (wrapper), `boxClass`. Other attributes pass to the box.
- Snippets: `leading` (top of the box), `attachments`, `banner`, `belowField`, `footerStart`, `hint` (replaces the key hints), `actions` (before the send button), `trailing` (after it) and `emptyMenu` (shown in the menu when it has no rows).
- `labels` takes any subset of `ComposerLabels` (every visible string: `input`, `placeholder`, `send`, `queue`, `stop`, `queuedPrefix`, `sendNow`, `clear`, `menu` and so on). `DEFAULT_COMPOSER_LABELS` holds the English defaults.
- The send button reads `send`, `queue` or `stop` from `sendAction()`. While the menu is open the textarea sets `aria-controls` and `aria-activedescendant` to the highlighted row.
- Hooks: `data-ra-composer`, `data-ra-composer-box`, `data-ra-composer-input`, `data-ra-send` (with `data-action` set to `send`, `queue` or `stop`), `data-ra-queued`, and `data-ra-menu-keep` (a press on an element with it never counts as outside the menu).

### `SlashMenu`

Rendered by `Composer` when a menu is open; use it directly for your own layout. The host owns keyboard state: the textarea keeps focus and the rows are never focusable.

- Props: `items`, `selected`, `onHover(index)`, `onDismiss()` (a press outside the list), `header` (`{ title, alias, onBack }`, a Back row), `id` (base of the row ids; default `ra-slash-menu`), `label`, `backLabel`, `badgeLabel`, `footer` (text, or `false` to hide the key hints), `keepSelector` (default `[data-ra-menu-keep]`), `icons`, `class`.
- Snippets: `row(item, { index, selected })` replaces a row's content; `empty` shows when there are no rows.
- Row fields: `multi` (a check box row that toggles in place and keeps the menu open), `group` (a title above the first row of a run), `disabled` (a reason string; the row shows it as unavailable), `badge`, `hint`, `detail`, `active`, and `run` and `complete` (Tab).
- Each row has the id `menuOptionId(id, index)`, which the input's `aria-activedescendant` points at.
- Hooks: `data-ra-slash-menu`, `data-ra-menu-row`, `data-selected`, `data-active`, `data-disabled`.

Composer tokens: `--ra-composer-width` (widest the box and menu grow, default `48rem`), `--ra-radius-panel` (10px), `--ra-z-menu` (30), `--ra-text-md` (input text, 15px), `--ra-text-2xs` (key hints, 11px) and `--ra-lh-read` (input line height, 1.6), on top of the surface, border, accent and focus tokens already in `styles.css`.

## Lists, tooltips and toasts

Windowed lists, tooltips and toasts follow the same split.

### Headless rules (`ui-core`)

| Rule | What it gives you |
|---|---|
| `shouldWindow(count, threshold?)` | True when a list should be windowed (default threshold 120; shorter lists render whole) |
| `buildOffsets(count, heightOf)` | Prefix sums of item heights (`Float64Array`; `offsets[count]` is the total) |
| `computeWindow(offsets, scrollTop, viewport, overscan)` | `{ start, end, padTop, padBottom, total }`: the items to mount and the space standing in for the rest |
| `scrollDeltaForIndex(offsets, index, scrollTop, viewport, align?)` | Signed px to scroll so an item lands at `"start"`, `"center"`, `"end"` or `"nearest"` (0 for an index outside the list) |
| `resolveTip(param)` | Normalises a tooltip param (string, `{ text, placement?, disabled? }`, or `null`/`undefined`/`false`) to `{ text, placement }`, or `null` when nothing shows |
| `placeTooltip({ trigger, bubble, viewport, placement?, margin?, gap? })` | Bubble position on `"top"` or `"bottom"`: flips when it does not fit, clamps inside the viewport, returns `caretX` |
| `tipOpenDelay(now, lastHiddenAt, otherOpen)` | 0 when another tooltip is open or one closed within 500 ms, else 450 ms |
| `createToastQueue(options?)` | A toast stack with a Svelte store contract (`subscribe`, `get`) and `add`, `remove`, `removeByKey`, `prompt`, `success`, `error`, `warning`, `info`, `connection`, `permanent`. Timers and ids are injectable, so it runs with no DOM |
| `addToast`, `removeToast`, `removeToastByKey` | The pure list transitions behind the queue. A toast with the same `key` replaces the earlier one |
| `TOAST_DURATIONS_MS` | Default lifetimes: success 4000, error 7000, warning 5000, info 4000, connection 5000, prompt 0 (stays until dismissed) |

A dismissed or replaced toast cancels its timer.

### Svelte components

```svelte
<script lang="ts">
  import "@reactive-agents/svelte/styles.css";
  import { VirtualList, Tooltip, tooltip, Toaster, createToaster } from "@reactive-agents/svelte/components";

  let list: VirtualList<Row>;
  const toast = createToaster();
</script>

<VirtualList bind:this={list} items={rows} label="Run timeline" estimate={30} overscan={8}>
  {#snippet item(row, index)}<RowView {row} {index} />{/snippet}
</VirtualList>
<button onclick={() => list.scrollToIndex(120, "center")}>Jump</button>

<button use:tooltip={"Delete run"}>Delete</button>
<Tooltip text="Pause the run" placement="bottom"><MyControl /></Tooltip>

<Toaster toaster={toast} bottom={24} side="right" />
<!-- toast.success("Saved"); toast.error("Run failed", detail, undefined, runId) -->
```

#### `VirtualList`

Mounts only what is on screen and keeps items in normal flow, so Tab order is native.

- Props: `items` (each item needs a stable `key`), `label` (the list's accessible name), `item` (snippet `(item, index)`), `estimate` (px assumed until measured, default 30), `overscan` (default 8), `threshold` (lists shorter than this render whole, default 120), `class`.
- Items are measured as they mount, so expanding rows keep the scroll height right. It follows the nearest scrolling ancestor, or the page.
- Each row announces `aria-setsize` and `aria-posinset`, so assistive tech hears the full count.
- `scrollToIndex(i, align?)` on a bound instance takes `"start" | "center" | "end" | "nearest"` (default `"nearest"`: no move when the row is visible).
- Hooks: `data-ra-virtual-list`, `data-ra-virtual-item`.

#### `Tooltip` and `use:tooltip`

One bubble is shared and portalled to `<body>`, so no `overflow` or transform ancestor clips it. Use the action on a control; use the `Tooltip` wrapper (props `text`, `placement`, `enabled`, `disabled`, `class`, `children`) when the target is a component that takes no tooltip prop.

- The action takes a string, `{ text, placement?, disabled?, enabled? }`, or nothing. Placement is `"top"` (default) or `"bottom"` and flips when there is no room.
- Hover opens it after a short delay (at once right after another closed). Keyboard focus (`:focus-visible` only) opens it at once. Escape, a press, scroll, resize or leaving closes it. Touch never opens it.
- While open it sets `aria-describedby` on the trigger, unless the trigger's `aria-label` already carries the same text.
- `enabled` is the host's switch (a user setting, say): a boolean, or a function read each time the tooltip would open, so a changed setting applies at once. `disabled` always blocks.
- Hooks: `data-ra-tooltip`, `data-side` on the bubble, `data-ra-tooltip-trigger` on the wrapper.

#### `Toaster`

Draws a `createToaster()` store: `success`, `error`, `warning`, `info`, `connection`, `prompt` (sticky, with buttons), `permanent`, `remove` and `removeByKey`. A later toast with the same `key` replaces the earlier one (one toast per run, one prompt per approval request).

- Props: `toaster` (defaults to the one set with `setToaster`; with neither it renders nothing), `bottom` (px, default 24, to clear a bottom bar), `side` (`"left"` or `"right"`, default right), `dismissLabel` (default `"Dismiss"`), `icons`, `class`.
- Snippets: `icon(toast)` replaces one toast's kind icon; `item(toast, { dismiss })` replaces the whole card.
- Errors and warnings use `role="alert"`; the rest use `role="status"`. A toast with `action` shows a link that dismisses it; `buttons` run `onClick` and dismiss afterwards unless `closeOnClick` is `false`.
- Share one toaster with a subtree through `setToaster(toaster)` and read it with `getToaster()`. For an app-wide toaster, export one module-level instance.
- Hooks: `data-ra-toaster`, `data-ra-toast`, `data-kind`.

### Tokens and icons

New `--ra-*` tokens for lists, tooltips and toasts: `--ra-surface-pop` and `--ra-shadow-pop` (tooltip and toast card; light and dark values), `--ra-z-toast` (50) and `--ra-z-tooltip` (60, so a tooltip stays above a toast). Icon ids used: `check-circle`, `alert-circle`, `alert`, `info`, `bolt` and `x`. The built-in set covers them, and an `icons` registry (prop or `setIconRegistry`) wins. Registry values are rendered as markup, so use static strings only.

## Cards and config shell

`ApprovalCard` (an approval gate on a tool call) and `QuestionCard` (a `request_user_input` question) cover a run paused on a person. `ConfigSection`, `FieldRow` and `ListField` build a settings form. None owns a store or makes a request: you pass `busy` and `error` in and perform the decision in a callback.

### Headless rules (`ui-core`)

Approval rules (`cards/approval-card`):

| Rule | What it gives you |
|---|---|
| `approvalArgRows(args, mask?)` | One `{ key, value }` row per top-level argument, values clipped to 160 characters (`MAX_ARG_CHARS`) on one line |
| `approvalFullArgs(args, mask?)` | The full parameters as readable text (pretty JSON; a string stays as is), capped at 20,000 characters (`MAX_FULL_ARG_CHARS`); `""` when there are none |
| `approvalArgsNeedDetail(args)` | True when the rows lose something the full text shows (a clipped, multi-line or nested value) |
| `approvalCardKey({ runId, gateId })` | `"runId\|gateId"`, the key one card is tracked under |
| `hideCardKey(hidden, key)` | The set with `key` added, for hosts that keep hidden cards in their own store |
| `approvalCardMode({ busy?, denying? })` | `"busy"` (wins), `"deny-reason"` or `"decide"` |
| `denyReasonOf(text)` | The trimmed reason, or `undefined` when blank |
| `cardDismissKind({ onHide?, onDismiss? })` | `"dismiss"`, `"hide"` or `undefined`; see below |

Question rules (`cards/question-card` and `cards/structured-questions`):

| Rule | What it gives you |
|---|---|
| `replyControl({ kind, schema })` | `"confirmation"`, `"choice"`, `"form"` or `"text"`. A `choice` with no usable options, or a `form` with no fields, falls back to `"text"` |
| `choiceOptions(schema)` | The non-blank string `schema.options` of a `choice` question |
| `formFields(schema)` | The `schema.fields` of a `form` question as `{ name, label, type, required }` (`type` is `text`, `number` or `boolean`); unnamed fields are skipped |
| `formValue(fields, draft)` | `{ value, missing }`: numbers as numbers, booleans as booleans, blank optional fields left out, `missing` lists blank required fields by label |
| `questionCardMode(busy)` | `"busy"` when a reply or a Dismiss is in flight, else `"reply"` |
| `questionsOf({ questions?, schema? })` | The typed questions of a structured ask, from `questions` or `schema.questions` (a durable pause stores them there). Malformed entries are dropped |
| `buildAnswers(questions, draft)` | `{ ok: true, answers }` (an id-keyed map) or `{ ok: false, errors }` (one message per question id). Checks required, number range, `maxLength`, pick counts and options unless `allowOther` |

List rules (`cards/list-edit`), all pure and returning a new array: `splitEntries(text)` (split on commas and new lines, trimmed), `addUnique(list, entries, keyOf?)` (first wins), `isListed(list, key, keyOf?)`, `removeAt(list, index)`, `replaceAt(list, index, item)`, `duplicateIssues(list, message, keyOf?)` and `issuesAt(issues, index)`. A `ListIssue` is `{ index, message }`.

### Two kinds of Dismiss

A card's Dismiss button does one of two different things, and you choose by the callback you pass:

- `onHide` only takes the card off the screen. The approval or question stays pending, reachable elsewhere (a run header, a "waiting on you" list). Nothing is sent.
- `onDismiss` is a decision your app sends, for example a request to the server that dismisses the gate. The card shows `busy="dismiss"` while you wait.

`cardDismissKind` reads which you wired. If you pass both, `onDismiss` wins. With neither there is no Dismiss button. The button carries `data-action="hide"` or `data-action="dismiss"` to match.

### `ApprovalCard`

```svelte
<script lang="ts">
  import "@reactive-agents/svelte/styles.css";
  import { ApprovalCard } from "@reactive-agents/svelte/components";
  import type { ApprovalDecision, ApprovalRequest } from "@reactive-agents/ui-core";

  let { approval }: { approval: ApprovalRequest } = $props();
  let busy = $state<ApprovalDecision | "dismiss" | undefined>();
  let error = $state<string | undefined>();
  let hidden = $state(false);

  // Your app performs the decision; the card only shows its state.
  async function decide(verdict: ApprovalDecision, reason?: string) {
    busy = verdict;
    error = undefined;
    try {
      await sendDecision(approval, verdict, reason); // your own request
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      busy = undefined;
    }
  }
  const redact = (text: string) => text.replace(/sk-[A-Za-z0-9]+/g, "sk-…");
</script>

{#if !hidden}
  <ApprovalCard
    {approval}
    {busy}
    {error}
    mask={redact}
    onApprove={() => decide("approve")}
    onDeny={(reason) => decide("deny", reason)}
    onHide={() => (hidden = true)}
  />
{/if}
```

`sendDecision` is your own request. The docs build does not type-check this example.

- Props: `approval` (`ApprovalRequest`: `runId`, `gateId`, `toolName`, `args`, optional `subAgent`), `onApprove`, `onDeny(reason)` (`reason` is `undefined` when left blank), `onHide`, `onDismiss`, `busy` (`"approve" | "deny" | "dismiss"`: the buttons are replaced by a status line), `busyText` (that line in your wording), `error` (why the last decision was refused), `mask`, `expanded` (start with the full parameters), `labels`, `icons`, `class`.
- Deny opens a reason row first; a refused denial keeps the typed reason.
- Snippets: `header({ approval, heading })` replaces the status line, `parameters({ approval })` the parameter block, `actions({ mode, approve, deny, dismiss, busy })` the whole button row, `icon(id)` the icon of a button.
- Hooks: `data-ra-approval`, `data-ra-tool` (the tool name), `data-mode` (`busy`, `deny-reason` or `decide`), `data-action` on each button (`approve`, `deny`, `deny-confirm`, `back`, `hide` or `dismiss`), plus `data-run-id` and `data-gate-id`.
- `ApprovalParams` is the parameter block on its own: one row per argument and, when a row loses detail, a toggle that swaps the rows for the full text. Props `args`, `open`, `mask`, `labels`.

The `ui-core` default shows parameter values as they are. It does not mask anything, so a gated call that carries a token or key shows it. Pass `mask` to hide secrets; it applies to both the rows and the full text.

### `QuestionCard`

```svelte
<script lang="ts">
  import { QuestionCard } from "@reactive-agents/svelte/components";
  import type { QuestionBusy, QuestionRequest } from "@reactive-agents/ui-core";

  let { question }: { question: QuestionRequest & { questions?: unknown } } = $props();
  let busy = $state<QuestionBusy | undefined>();
  let error = $state<string | undefined>();

  async function reply(value: unknown) {
    busy = "reply";
    try {
      await sendAnswer(question, value); // your own request
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      busy = undefined;
    }
  }
</script>

<QuestionCard
  {question}
  {busy}
  {error}
  onReply={reply}
  onInvalid={(message) => (error = message)}
  onDismiss={() => { busy = "dismiss"; void sendDismiss(question); }}
/>
```

`sendAnswer` and `sendDismiss` are your own requests; this example is not type-checked.

- Props: `question` (`QuestionRequest`: `runId`, `interactionId`, `kind`, `prompt`, `schema`, plus `questions` for a structured ask), `onReply(value)`, `onInvalid(message)` (a required form field left blank), `onHide`, `onDismiss`, `busy` (`"reply" | "dismiss"`), `error`, `labels`, `class`.
- The reply control follows `replyControl`: yes/no for `confirmation`, buttons for `choice`, fields for `form`, otherwise a free-text box. A structured ask replaces the kind's control with `QuestionForm`, and `onReply` then receives the id-keyed answer map. The card is keyed on `interactionId`, so a follow-up question starts with a clean box.
- Snippets: `header({ question, heading })`, `prompt({ question })`, `reply({ question, send })` (the whole reply control), `structured({ questions, send })` (only the structured form), `actions({ dismiss })` (the Dismiss row).
- Hooks: `data-ra-question`, `data-mode` (`busy` or `reply`), `data-action` on Dismiss, `data-run-id`, `data-interaction-id`.
- `QuestionReply` (props `kind`, `schema`, `questions`, `onSend`, `onInvalid`, `labels`, `structured`; hooks `data-ra-question-reply`, `data-control`) and `QuestionForm` (props `questions`, `onSend`, `disabled`, `labels`) work alone in a different frame.

### `ConfigSection`, `FieldRow` and `ListField`

```svelte
<script lang="ts">
  import { ConfigSection, FieldRow, ListField } from "@reactive-agents/svelte/components";
  import { addUnique, removeAt, splitEntries, duplicateIssues } from "@reactive-agents/ui-core";

  let open = $state(true);
  let blocked = $state<string[]>([]);
  const issues = $derived(duplicateIssues(blocked, (k) => `${k} is listed twice.`));
</script>

<ConfigSection id="guardrails" title="Guardrails" open={open} onToggle={() => (open = !open)}>
  {#snippet head()}{blocked.length} blocked{/snippet}
  <FieldRow label="Blocked phrases" for="blocked" description="Runs that match are stopped.">
    {#snippet control()}
      <ListField
        id="blocked"
        items={blocked}
        {issues}
        onAdd={(text) => {
          const entries = splitEntries(text);
          if (entries.length === 0) return false;
          blocked = addUnique(blocked, entries);
        }}
        onRemove={(i) => (blocked = removeAt(blocked, i))}
      />
    {/snippet}
  </FieldRow>
</ConfigSection>
```

- `ConfigSection`: props `id`, `open`, `onToggle`, `title`, `icon` (an icon id), `flat`, `hideTitle`, `idPrefix` (default `ra-config`), `icons`, `class`; snippets `head` (a short summary beside the title) and the body. It is collapsible by default. `flat` makes a plain, always-open panel for layouts where a nav picks what shows; `hideTitle` keeps that heading for screen readers only. Your app owns the open state. Element ids are `{idPrefix}-section-{id}`, `{idPrefix}-head-{id}` and `{idPrefix}-panel-{id}`, for deep links. Hooks: `data-ra-config-section`, `data-open`, `data-flat`.
- `FieldRow`: label and help on the left, the control on the right (stacked under 720px). Props `label`, `for` (the control's id; the help text gets the id `${for}-hint` for `aria-describedby`), `description`, `wide`, `class`; snippets `help` (rich help text in place of `description`) and `control`. Hook: `data-ra-field-row`.
- `ListField`: props `id`, `items`, `text` (an entry's label; default `String`), `onAdd(text)` (return `false` to reject the entry and keep the text in the box), `onRemove(index)`, `issues`, `draft` (bindable), `variant` (`"chips"` default, or `"rows"`), `suggestions`, `labels`, `icons`, `class`. Snippets: `item({ item, index, text, remove, issues })` replaces an entry (it then draws its own remove button), `draftExtras` adds controls between the box and Add, `below` goes under the add row, `empty` shows when there are no entries. Hooks: `data-ra-list-field`, `data-variant`, `data-ra-list-item`.

### Labels and tokens

Pass any subset of `ApprovalCardLabels`, `QuestionCardLabels` or `ListFieldLabels` as `labels` to reword or translate. Defaults: `DEFAULT_APPROVAL_LABELS`, `DEFAULT_QUESTION_LABELS`, `DEFAULT_LIST_FIELD_LABELS`.

New tokens: `--ra-card-rail` (the 2px rail down the left of a card; default `--ra-warn`), `--ra-card-tool` (the tool name in an approval card; default `--ra-fg-muted`), `--ra-field-control-width` (default 280px) and `--ra-field-control-width-wide` (default 340px), the control column of a `FieldRow`. They carry `var()` fallbacks and take their colours from tokens that already have light and dark values, so they have no dark set of their own.

## What's Next

- [Agentic UI Core](/features/agentic-ui-core/): the protocol, run state and the other Svelte blocks
- [Context Window Views and Markdown](/features/agentic-ui-context-and-markdown/): the context gauge, chart and findings, and the optional `Markdown` component
- [Web Integration](/guides/web-integration/): React, Vue and Svelte bindings
