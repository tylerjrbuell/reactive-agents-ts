<script lang="ts">
  /**
   * A chat input: a textarea with a send / queue / stop button, a queued-message strip, an
   * optional slash menu, file drop and paste, and a highlight layer for recognised tokens.
   * It makes no request and owns no app state; the key rules, queue rules and command rules come
   * from ui-core (`composerKeyAction`, `queueMessage`, `createComposer`).
   *
   * Two ways to drive it.
   * - Drop in: pass `composer` (from ui-core `createComposer`). The controller owns the text, the
   *   queued message, the menu and the key handling; the component renders it and forwards events.
   * - Controlled: pass `value` (bindable), `sending`, `queued`, `sendAction` and the menu state
   *   (`menuOpen`, `menuIndex`, `menuItems`), and handle `onSubmit`, `onStop`, `onMenuMove`,
   *   `onMenuPick`, `onMenuClose`, `onClearQueued`, `onSendQueuedNow`. Use this when the app already
   *   keeps that state (Cortex does).
   *
   * Slots (snippets): `leading` (top of the box), `attachments` (chips and pickers above the text),
   * `banner` (a notice above the text), `belowField` (a note under the text), `footerStart`,
   * `hint` (replaces the key hints), `actions` (footer controls before the send button), `trailing`
   * (after it) and `emptyMenu` (shown in the menu when it has no rows).
   *
   * Customize: `--ra-*` variables (`--ra-surface`, `--ra-border-strong`, `--ra-accent`,
   * `--ra-accent-fill`, `--ra-radius-panel`, `--ra-text-md`, `--ra-lh-read`, `--ra-composer-width`,
   * `--ra-z-menu`); `class` (the wrapper), `boxClass` and extra attributes (the box); the `icons`
   * registry; every visible string through `labels`. Hooks: `data-ra-composer`, `data-ra-composer-box`,
   * `data-ra-composer-input`, `data-ra-send` (with `data-action`), `data-ra-queued`,
   * `data-ra-menu-keep` (a press here never counts as "outside" the menu).
   */
  import { untrack, type Snippet } from "svelte";
  import type { HTMLAttributes } from "svelte/elements";
  import {
    composerAction,
    composerKeyAction,
    composerKeyHandled,
    menuOptionId,
    queuePreview,
    type Composer as ComposerController,
    type ComposerState,
    type SlashMenuItem,
  } from "@reactive-agents/ui-core";
  import RaButton from "./RaButton.svelte";
  import RaIcon from "./RaIcon.svelte";
  import SlashMenu from "./SlashMenu.svelte";
  import { tooltip } from "./tooltip.js";
  import type { IconRegistry } from "./icons.js";
  import { DEFAULT_COMPOSER_LABELS, type ComposerLabels } from "@reactive-agents/ui-core";

  interface Props extends Omit<HTMLAttributes<HTMLDivElement>, "class" | "children"> {
    /** Drive the composer from a ui-core controller (drop-in mode). */
    composer?: ComposerController | undefined;
    /** Controlled mode: the text. */
    value?: string;
    /** Caret offset in the text, kept in sync on input, click and key moves. */
    caret?: number;
    /** The textarea, for focus management by the host. */
    inputEl?: HTMLTextAreaElement | null;
    /** Controlled mode: a run is going. */
    sending?: boolean;
    /** Controlled mode: the message parked until the run ends. */
    queued?: string | null;
    /** What the send button does; default: stop for an empty input while running, queue for text while running, else send. */
    sendAction?: "send" | "queue" | "stop" | undefined;
    /** The send button waits for the server (a stop in flight): inert. Shows `busyText` when given. */
    busy?: boolean;
    /** Text shown on the busy send button (with a clock icon). */
    busyText?: string | undefined;
    /** Overrides the send button's accessible name and tooltip. */
    sendLabel?: string | undefined;
    /** Controlled mode: a menu is open and owns Arrow, Tab, Enter and Escape. */
    menuOpen?: boolean;
    /** Controlled mode: the highlighted menu row. */
    menuIndex?: number;
    /** Controlled mode: Enter sends even with the menu open (the typed command is already complete). */
    enterSends?: boolean;
    /** Controlled mode: rows to render in the menu inside this component. Omit to render a `SlashMenu` yourself. */
    menuItems?: readonly SlashMenuItem[] | undefined;
    /** A Back row for a command's panel. */
    menuHeader?: { readonly title: string; readonly alias: string; readonly onBack: () => void } | undefined;
    /** Controlled mode: the menu's hover, dismiss. */
    onMenuHover?: (index: number) => void;
    onMenuDismiss?: () => void;
    /** Base id of the menu (rows are `<id>-opt-<n>`); default derived. Set it when you render the `SlashMenu` yourself. */
    menuId?: string | undefined;
    /** Selector of elements outside the box whose presses do not dismiss the menu. */
    menuKeepSelector?: string | undefined;
    /** Text pieces to draw behind the textarea; marked pieces get the highlight. Must concatenate to `value`. */
    highlights?: readonly { readonly text: string; readonly mark: boolean }[] | undefined;
    /** Id of an element that describes the input (a note for assistive tech). */
    describedBy?: string | undefined;
    /** Show the "/ commands" hint. Default: true when a controller or a menu is present. */
    commandHint?: boolean | undefined;
    /** Files dropped on the box or pasted into it. */
    onFiles?: ((files: File[]) => void | Promise<void>) | undefined;
    /** Runs first on every key press; return true when it handled the key (the default is prevented, nothing else runs). */
    onShortcut?: ((e: KeyboardEvent) => boolean) | undefined;
    /** Controlled mode callbacks. */
    onSubmit?: () => void;
    onStop?: () => void;
    onMenuMove?: (delta: 1 | -1) => void;
    onMenuPick?: (via: "tab" | "enter") => void;
    onMenuClose?: () => void;
    onClearQueued?: () => void;
    onSendQueuedNow?: () => void;
    /** The host's tooltip switch for the send button and the queued preview (see `tooltip`'s `enabled`). Default on. */
    tooltipEnabled?: boolean | (() => boolean);
    /** Visible strings (any subset). */
    labels?: Partial<ComposerLabels>;
    rows?: number;
    /** Registry that wins over the one in context. */
    icons?: IconRegistry | undefined;
    /** Class of the wrapper. */
    class?: string;
    /** Class of the box. */
    boxClass?: string;
    leading?: Snippet;
    attachments?: Snippet;
    banner?: Snippet;
    belowField?: Snippet;
    footerStart?: Snippet;
    hint?: Snippet;
    actions?: Snippet;
    trailing?: Snippet;
    emptyMenu?: Snippet;
  }

  let {
    composer,
    value = $bindable(""),
    caret = $bindable(0),
    inputEl = $bindable(null),
    sending: sendingProp = false,
    queued: queuedProp = null,
    sendAction: sendActionProp,
    busy = false,
    busyText,
    sendLabel,
    menuOpen: menuOpenProp = false,
    menuIndex: menuIndexProp = 0,
    enterSends = false,
    menuItems: menuItemsProp,
    menuHeader,
    onMenuHover,
    onMenuDismiss,
    menuId,
    menuKeepSelector,
    highlights,
    describedBy,
    commandHint,
    onFiles,
    onShortcut,
    onSubmit,
    onStop,
    onMenuMove,
    onMenuPick,
    onMenuClose,
    onClearQueued,
    onSendQueuedNow,
    tooltipEnabled = true,
    labels: labelsProp,
    rows = 3,
    icons,
    class: className = "",
    boxClass = "",
    leading,
    attachments,
    banner,
    belowField,
    footerStart,
    hint,
    actions,
    trailing,
    emptyMenu,
    ...rest
  }: Props = $props();

  const uid = $props.id();
  const labels = $derived({ ...DEFAULT_COMPOSER_LABELS, ...labelsProp });

  // Drop-in mode: mirror the controller's state (seeded, so a server render shows it too).
  let snap = $state.raw<ComposerState | undefined>(untrack(() => composer?.getState()));
  $effect(() => {
    const c = composer;
    if (!c) {
      snap = undefined;
      return;
    }
    return c.subscribe((s) => {
      snap = s;
    });
  });

  const text = $derived(snap && composer ? snap.text : value);
  const sending = $derived(snap && composer ? snap.sending : sendingProp);
  const queued = $derived(snap && composer ? snap.queued : queuedProp);
  const ctlMenu = $derived(snap && composer ? composer.menu() : undefined);
  const menuOpen = $derived(ctlMenu ? ctlMenu.open : menuOpenProp);
  const menuIndex = $derived(ctlMenu ? ctlMenu.index : menuIndexProp);
  const menuItems = $derived(ctlMenu ? ctlMenu.items : menuItemsProp);
  const action = $derived(
    snap && composer ? composer.sendAction() : (sendActionProp ?? composerAction({ sending, hasText: text.trim() !== "" })),
  );
  const hasText = $derived(text.trim() !== "");
  const menuBase = $derived(menuId ?? `${uid}-menu`);
  const showCommandHint = $derived(commandHint ?? (composer !== undefined || menuItemsProp !== undefined));

  function setText(next: string, at: number) {
    if (composer) composer.setText(next, at);
    else {
      value = next;
      caret = at;
    }
  }
  const syncCaret = () => {
    if (!inputEl) return;
    const at = inputEl.selectionStart ?? text.length;
    if (composer) composer.setCaret(at);
    else caret = at;
  };

  function onKey(e: KeyboardEvent) {
    if (onShortcut?.(e) === true) {
      e.preventDefault();
      return;
    }
    if (composer) {
      if (composer.keydown(e).handled) e.preventDefault();
      return;
    }
    const k = composerKeyAction(e, { menuOpen, enterSends, hasQueued: queued !== null });
    if (composerKeyHandled(k)) e.preventDefault();
    if (k.kind === "menu-move") onMenuMove?.(k.delta);
    else if (k.kind === "menu-pick") onMenuPick?.(k.via);
    else if (k.kind === "menu-close") onMenuClose?.();
    else if (k.kind === "clear-queued") onClearQueued?.();
    else if (k.kind === "submit") onSubmit?.();
  }

  function press() {
    if (composer) {
      if (action === "stop") composer.stop();
      else void composer.submit();
      return;
    }
    if (action === "stop") onStop?.();
    else onSubmit?.();
  }
  const sendNow = () => (composer ? composer.sendQueuedNow() : onSendQueuedNow?.());
  const clearQueued = () => (composer ? composer.clearQueued() : onClearQueued?.());

  // Drop and paste: files go to the host's checks, text drops and pastes stay the browser's.
  let dropping = $state(false);
  const hasFiles = (dt: DataTransfer | null) => dt !== null && Array.from(dt.types).includes("Files");
  function onDragOver(e: DragEvent) {
    if (!onFiles || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    dropping = true;
  }
  function onDrop(e: DragEvent) {
    dropping = false;
    if (!onFiles || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    void onFiles(Array.from(e.dataTransfer?.files ?? []));
  }
  function onPaste(e: ClipboardEvent) {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (!onFiles || files.length === 0) return;
    // A copied file or screenshot has no text worth pasting; keep any text the clipboard also carries.
    if (!e.clipboardData?.getData("text/plain")) e.preventDefault();
    void onFiles(files);
  }

  // Highlight layer: a mirror of the text behind the transparent textarea, same box and wrapping.
  const hasMarks = $derived(highlights?.some((p) => p.mark) === true);
  let mirrorEl = $state<HTMLDivElement | null>(null);
  const syncScroll = () => {
    if (mirrorEl && inputEl) mirrorEl.scrollTop = inputEl.scrollTop;
  };
  $effect(() => {
    if (mirrorEl) syncScroll();
  });

  const label = $derived(
    sendLabel ?? (action === "stop" ? labels.stop : action === "queue" ? labels.queue : labels.send),
  );
  const tip = $derived(action === "queue" ? labels.queueTip : label);
</script>

<div class="ra-composer-wrap {className}" data-ra-composer>
  {#if queued !== null}
    <div class="queued" data-ra-queued>
      <RaIcon name="steps" {icons} />
      <span class="what" use:tooltip={{ text: queued, enabled: tooltipEnabled }}>{labels.queuedPrefix} <span class="msg">“{queuePreview(queued)}”</span></span>
      {#if sending}
        <span class="when">{labels.queuedWaiting}</span>
      {:else}
        <RaButton variant="primary" onclick={sendNow}>{labels.sendNow}</RaButton>
      {/if}
      <RaButton variant="ghost" aria-label={labels.clearQueued} onclick={clearQueued}>{labels.clear}</RaButton>
    </div>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div {...rest} class="box {boxClass}" class:dropping data-ra-composer-box data-ra-menu-keep ondragover={onDragOver} ondragleave={() => (dropping = false)} ondrop={onDrop}>
    {#if leading}{@render leading()}{/if}
    {#if attachments}{@render attachments()}{/if}
    {#if banner}{@render banner()}{/if}
    <div class="field">
      {#if hasMarks && highlights}
        <div class="mirror" bind:this={mirrorEl} aria-hidden="true" data-ra-composer-highlights>{#each highlights as p, i (i)}{#if p.mark}<mark>{p.text}</mark>{:else}{p.text}{/if}{/each}{" "}</div>
      {/if}
      <textarea
        bind:this={inputEl}
        aria-label={labels.input}
        aria-describedby={describedBy}
        aria-controls={menuOpen ? menuBase : undefined}
        aria-activedescendant={menuOpen ? menuOptionId(menuBase, menuIndex) : undefined}
        placeholder={sending ? labels.placeholderRunning : labels.placeholder}
        {rows}
        value={text}
        onkeydown={onKey}
        oninput={(e) => setText(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
        onkeyup={syncCaret}
        onclick={syncCaret}
        onselect={syncCaret}
        onfocus={syncCaret}
        onscroll={syncScroll}
        onpaste={onPaste}
        data-ra-composer-input
        data-ra-menu-keep
      ></textarea>
    </div>
    {#if belowField}{@render belowField()}{/if}
    <div class="foot">
      {#if footerStart}{@render footerStart()}{/if}
      <span class="hint">
        {#if hint}
          {@render hint()}
        {:else}
          {#if showCommandHint}<kbd>/</kbd> {labels.commandsHint}{/if}
          {#if sending}<kbd>Enter</kbd> {labels.enterQueue} <kbd>Esc</kbd> {labels.clearHint}{:else}<kbd>Enter</kbd> {labels.enterSend} <kbd>Shift Enter</kbd> {labels.newLine}{/if}
        {/if}
      </span>
      {#if actions}{@render actions()}{/if}
      <button
        type="button"
        class="send"
        class:stop={action === "stop"}
        class:queue={action === "queue"}
        disabled={busy || (action === "send" && !hasText)}
        aria-busy={busy}
        aria-label={label}
        use:tooltip={{ text: tip, enabled: tooltipEnabled }}
        data-ra-send
        data-action={action}
        onclick={press}
      >
        {#if busy && busyText}
          <RaIcon name="clock" {icons} /><span>{busyText}</span>
        {:else if action === "stop"}
          <RaIcon name="stop" {icons} />
        {:else if action === "queue"}
          <RaIcon name="clock" {icons} /><span>{labels.queueShort}</span>
        {:else}
          <RaIcon name="send" {icons} />
        {/if}
      </button>
      {#if trailing}{@render trailing()}{/if}
    </div>
  </div>
  {#if menuOpen && menuItems}
    <SlashMenu
      id={menuBase}
      items={menuItems}
      selected={menuIndex}
      header={menuHeader}
      label={labels.menu}
      {icons}
      empty={emptyMenu}
      keepSelector={menuKeepSelector}
      onHover={(i) => (composer ? composer.hover(i) : onMenuHover?.(i))}
      onDismiss={() => (composer ? composer.dismissMenu() : onMenuDismiss?.())}
    />
  {/if}
</div>

<style>
  .ra-composer-wrap { position: relative; flex-shrink: 0; width: 100%; max-width: var(--ra-composer-width, 48rem); margin: 0 auto; font-family: var(--ra-font); }
  .queued {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
    padding: 6px 10px;
    border-radius: var(--ra-radius);
    background: var(--ra-surface-raised);
    font-size: var(--ra-text-xs);
    color: var(--ra-fg-muted);
  }
  .what { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .msg { color: var(--ra-fg); }
  .when { color: var(--ra-fg-subtle); white-space: nowrap; }
  .box {
    position: relative;
    border: 1px solid var(--ra-border-strong);
    border-radius: var(--ra-radius-panel, 10px);
    background: var(--ra-surface);
    transition: border-color var(--ra-duration), box-shadow var(--ra-duration);
  }
  .box.dropping, .box:focus-within { border-color: var(--ra-accent); box-shadow: 0 0 0 3px var(--ra-accent-tint); }
  .field { position: relative; }
  /* The mirror and the textarea share every metric that affects wrapping. */
  textarea, .mirror {
    display: block;
    box-sizing: border-box;
    width: 100%;
    min-height: 64px;
    max-height: 40vh;
    margin: 0;
    padding: 10px 14px;
    border: 0;
    font: 400 var(--ra-text-md, 15px) / var(--ra-lh-read, 1.6) var(--ra-font);
    letter-spacing: normal;
    white-space: pre-wrap;
    overflow-wrap: break-word;
    scrollbar-gutter: stable;
  }
  textarea { position: relative; background: transparent; color: var(--ra-fg); resize: none; outline: none; }
  .mirror { position: absolute; inset: 0; overflow: hidden; color: transparent; pointer-events: none; }
  /* Background only: no padding, border or weight change, so the mirror never shifts a glyph. */
  .mirror mark { color: transparent; background: var(--ra-accent-tint); border-radius: 3px; box-shadow: inset 0 -1px 0 var(--ra-accent); }
  /* The controls wrap onto a second row when they cannot fit; the hint never claims room from the send button. */
  .foot { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; padding: 0 8px 8px; }
  /* The hint takes the leftover width and clips on one line (it shrinks to nothing on a narrow box) instead of wrapping into a tall column that pushes Send off-screen. */
  .hint { flex: 1 1 0; min-width: 0; overflow: hidden; white-space: nowrap; display: inline-flex; flex-wrap: nowrap; align-items: center; gap: 4px 6px; font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 20px), transparent); mask-image: linear-gradient(to right, #000 calc(100% - 20px), transparent); }
  /* A phone-width box has no room for the keyboard hints (and no Enter key to name): hide them rather than show a lone "/". */
  @media (max-width: 520px) {
    .hint { display: none; }
  }
  kbd {
    padding: 0 5px;
    border: 1px solid var(--ra-border-strong);
    border-radius: 4px;
    font-family: var(--ra-font-mono);
    font-size: var(--ra-text-2xs, 11px);
    line-height: 18px;
    color: var(--ra-fg-muted);
  }
  .send {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    margin-left: auto; /* alone on a wrapped row it sits at the end, where the eye looks for it */
    min-width: 32px;
    height: 32px;
    padding: 0 8px;
    border: 0;
    border-radius: var(--ra-radius);
    background: var(--ra-accent-fill);
    color: var(--ra-accent-fg);
    font: 500 var(--ra-text-xs) var(--ra-font);
    cursor: pointer;
  }
  .send:hover:not(:disabled) { filter: brightness(1.08); }
  .send.stop { background: var(--ra-surface-raised); color: var(--ra-fg); }
  .send:disabled { opacity: 0.45; cursor: not-allowed; }
  .send:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 2px; }
  @media (prefers-reduced-motion: reduce) {
    .box { transition: none; }
  }
</style>
