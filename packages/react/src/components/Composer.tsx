import * as React from "react";
import {
  DEFAULT_COMPOSER_LABELS,
  composerAction,
  composerKeyAction,
  composerKeyHandled,
  menuOptionId,
  queuePreview,
  type Composer as ComposerController,
  type ComposerLabels,
  type IconRegistry,
  type SlashMenuItem,
} from "@reactive-agents/ui-core";
import { useComposerState } from "../hooks/use-composer.js";
import { RaButton } from "./RaButton.js";
import { RaIcon } from "./icons.js";
import { SlashMenu } from "./SlashMenu.js";
import { useTooltip } from "./Tooltip.js";

/** Props of {@link Composer}. Extra attributes pass to the box. */
export interface ComposerProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "className" | "children" | "onSubmit"> {
  /** Drive the composer from a ui-core controller (drop-in mode). */
  readonly composer?: ComposerController | undefined;
  /** Controlled mode: the text. */
  readonly value?: string;
  /** Controlled mode: the text changed. */
  readonly onValueChange?: (value: string) => void;
  /** Caret offset in the text, reported on input, click and key moves. */
  readonly onCaretChange?: (caret: number) => void;
  /** The textarea, for focus management by the host. */
  readonly inputRef?: React.Ref<HTMLTextAreaElement>;
  /** Controlled mode: a run is going. */
  readonly sending?: boolean;
  /** Controlled mode: the message parked until the run ends. */
  readonly queued?: string | null;
  /** What the send button does; default: stop for an empty input while running, queue for text while running, else send. */
  readonly sendAction?: "send" | "queue" | "stop" | undefined;
  /** The send button waits for the server (a stop in flight): inert. Shows `busyText` when given. */
  readonly busy?: boolean;
  /** Text shown on the busy send button (with a clock icon). */
  readonly busyText?: string | undefined;
  /** Overrides the send button's accessible name and tooltip. */
  readonly sendLabel?: string | undefined;
  /** Controlled mode: a menu is open and owns Arrow, Tab, Enter and Escape. */
  readonly menuOpen?: boolean;
  /** Controlled mode: the highlighted menu row. */
  readonly menuIndex?: number;
  /** Controlled mode: Enter sends even with the menu open (the typed command is already complete). */
  readonly enterSends?: boolean;
  /** Controlled mode: rows to render in the menu inside this component. Omit to render a `SlashMenu` yourself. */
  readonly menuItems?: readonly SlashMenuItem[] | undefined;
  /** A Back row for a command's panel. */
  readonly menuHeader?: { readonly title: string; readonly alias: string; readonly onBack: () => void } | undefined;
  /** Controlled mode: the menu's hover. */
  readonly onMenuHover?: (index: number) => void;
  /** Controlled mode: the menu was dismissed. */
  readonly onMenuDismiss?: () => void;
  /** Base id of the menu (rows are `<id>-opt-<n>`); default derived. Set it when you render the `SlashMenu` yourself. */
  readonly menuId?: string | undefined;
  /** Selector of elements outside the box whose presses do not dismiss the menu. */
  readonly menuKeepSelector?: string | undefined;
  /** Text pieces to draw behind the textarea; marked pieces get the highlight. Must concatenate to the value. */
  readonly highlights?: readonly { readonly text: string; readonly mark: boolean }[] | undefined;
  /** Id of an element that describes the input (a note for assistive tech). */
  readonly describedBy?: string | undefined;
  /** Show the "/ commands" hint. Default: true when a controller or a menu is present. */
  readonly commandHint?: boolean | undefined;
  /** Files dropped on the box or pasted into it. */
  readonly onFiles?: ((files: File[]) => void | Promise<void>) | undefined;
  /** Runs first on every key press; return true when it handled the key (the default is prevented, nothing else runs). */
  readonly onShortcut?: ((e: KeyboardEvent) => boolean) | undefined;
  /** Controlled mode callbacks. */
  readonly onSubmit?: () => void;
  readonly onStop?: () => void;
  readonly onMenuMove?: (delta: 1 | -1) => void;
  readonly onMenuPick?: (via: "tab" | "enter") => void;
  readonly onMenuClose?: () => void;
  readonly onClearQueued?: () => void;
  readonly onSendQueuedNow?: () => void;
  /** The host's tooltip switch for the send button and the queued preview. Default on. */
  readonly tooltipEnabled?: boolean | (() => boolean);
  /** Visible strings (any subset). */
  readonly labels?: Partial<ComposerLabels>;
  readonly rows?: number;
  /** Registry that wins over the one in context. */
  readonly icons?: IconRegistry | undefined;
  /** Class of the wrapper. */
  readonly className?: string;
  /** Class of the box. */
  readonly boxClass?: string;
  /** Top of the box. */
  readonly leading?: React.ReactNode;
  /** Chips and pickers above the text. */
  readonly attachments?: React.ReactNode;
  /** A notice above the text. */
  readonly banner?: React.ReactNode;
  /** A note under the text. */
  readonly belowField?: React.ReactNode;
  /** Start of the footer. */
  readonly footerStart?: React.ReactNode;
  /** Replaces the key hints. */
  readonly hint?: React.ReactNode;
  /** Footer controls before the send button. */
  readonly actions?: React.ReactNode;
  /** After the send button. */
  readonly trailing?: React.ReactNode;
  /** Shown in the menu when it has no rows. */
  readonly emptyMenu?: React.ReactNode;
}

const hasFiles = (dt: DataTransfer | null): boolean => dt !== null && Array.from(dt.types).includes("Files");

/**
 * A chat input: a textarea with a send / queue / stop button, a queued-message strip, an optional
 * slash menu, file drop and paste, and a highlight layer for recognised tokens. It makes no
 * request and owns no app state; the key rules, queue rules and command rules come from ui-core
 * (`composerKeyAction`, `queueMessage`, `createComposer`).
 *
 * Two ways to drive it.
 * - Drop in: pass `composer` (from ui-core `createComposer`). The controller owns the text, the
 *   queued message, the menu and the key handling; the component renders it and forwards events.
 * - Controlled: pass `value` + `onValueChange`, `sending`, `queued`, `sendAction` and the menu
 *   state (`menuOpen`, `menuIndex`, `menuItems`), and handle `onSubmit`, `onStop`, `onMenuMove`,
 *   `onMenuPick`, `onMenuClose`, `onClearQueued`, `onSendQueuedNow`.
 *
 * Slots are ReactNode props: `leading`, `attachments`, `banner`, `belowField`, `footerStart`,
 * `hint`, `actions`, `trailing`, `emptyMenu`. Every visible string goes through `labels`. Hooks:
 * `data-ra-composer`, `data-ra-composer-box`, `data-ra-composer-input`, `data-ra-send` (with
 * `data-action`), `data-ra-queued`, `data-ra-menu-keep`.
 */
export function Composer({
  composer,
  value = "",
  onValueChange,
  onCaretChange,
  inputRef,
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
  className = "",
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
}: ComposerProps): React.ReactElement {
  const uid = React.useId();
  const labels = { ...DEFAULT_COMPOSER_LABELS, ...labelsProp };
  const snap = useComposerState(composer);
  const ctl = snap && composer ? composer : undefined;

  const text = snap && ctl ? snap.text : value;
  const sending = snap && ctl ? snap.sending : sendingProp;
  const queued = snap && ctl ? snap.queued : queuedProp;
  const ctlMenu = ctl ? ctl.menu() : undefined;
  const menuOpen = ctlMenu ? ctlMenu.open : menuOpenProp;
  const menuIndex = ctlMenu ? ctlMenu.index : menuIndexProp;
  const menuItems = ctlMenu ? ctlMenu.items : menuItemsProp;
  const hasText = text.trim() !== "";
  const action = ctl ? ctl.sendAction() : (sendActionProp ?? composerAction({ sending, hasText }));
  const menuBase = menuId ?? `${uid}-menu`;
  const showCommandHint = commandHint ?? (composer !== undefined || menuItemsProp !== undefined);

  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const mirrorRef = React.useRef<HTMLDivElement | null>(null);
  const setTextareaRef = React.useCallback(
    (el: HTMLTextAreaElement | null) => {
      textareaRef.current = el;
      if (typeof inputRef === "function") inputRef(el);
      else if (inputRef) (inputRef as React.MutableRefObject<HTMLTextAreaElement | null>).current = el;
    },
    [inputRef],
  );

  const setText = (next: string, at: number): void => {
    if (ctl) ctl.setText(next, at);
    else {
      onValueChange?.(next);
      onCaretChange?.(at);
    }
  };
  const syncCaret = (): void => {
    const el = textareaRef.current;
    if (!el) return;
    const at = el.selectionStart ?? text.length;
    if (ctl) ctl.setCaret(at);
    else onCaretChange?.(at);
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    const native = e.nativeEvent;
    if (onShortcut?.(native) === true) {
      e.preventDefault();
      return;
    }
    if (ctl) {
      if (ctl.keydown(native).handled) e.preventDefault();
      return;
    }
    const k = composerKeyAction(native, { menuOpen, enterSends, hasQueued: queued !== null });
    if (composerKeyHandled(k)) e.preventDefault();
    if (k.kind === "menu-move") onMenuMove?.(k.delta);
    else if (k.kind === "menu-pick") onMenuPick?.(k.via);
    else if (k.kind === "menu-close") onMenuClose?.();
    else if (k.kind === "clear-queued") onClearQueued?.();
    else if (k.kind === "submit") onSubmit?.();
  };

  const press = (): void => {
    if (ctl) {
      if (action === "stop") ctl.stop();
      else void ctl.submit();
      return;
    }
    if (action === "stop") onStop?.();
    else onSubmit?.();
  };
  const sendNow = (): void => {
    if (ctl) void ctl.sendQueuedNow();
    else onSendQueuedNow?.();
  };
  const clearQueued = (): void => {
    if (ctl) ctl.clearQueued();
    else onClearQueued?.();
  };

  // Drop and paste: files go to the host's checks, text drops and pastes stay the browser's.
  const [dropping, setDropping] = React.useState(false);
  const onDragOver = (e: React.DragEvent): void => {
    if (!onFiles || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    setDropping(true);
  };
  const onDrop = (e: React.DragEvent): void => {
    setDropping(false);
    if (!onFiles || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    void onFiles(Array.from(e.dataTransfer.files ?? []));
  };
  const onPaste = (e: React.ClipboardEvent): void => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (!onFiles || files.length === 0) return;
    // A copied file or screenshot has no text worth pasting; keep any text the clipboard also carries.
    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    void onFiles(files);
  };

  // Highlight layer: a mirror of the text behind the transparent textarea, same box and wrapping.
  const hasMarks = highlights?.some((p) => p.mark) === true;
  const syncScroll = (): void => {
    if (mirrorRef.current && textareaRef.current) mirrorRef.current.scrollTop = textareaRef.current.scrollTop;
  };
  React.useEffect(() => {
    syncScroll();
  });

  const label = sendLabel ?? (action === "stop" ? labels.stop : action === "queue" ? labels.queue : labels.send);
  const tip = action === "queue" ? labels.queueTip : label;
  const queuedTip = useTooltip<HTMLSpanElement>({ text: queued ?? "", enabled: tooltipEnabled });
  const sendTip = useTooltip<HTMLButtonElement>({ text: tip, enabled: tooltipEnabled });

  return (
    <div className={`ra-composer-wrap ${className}`.trim()} data-ra-composer="">
      {queued !== null ? (
        <div className="ra-composer-queued" data-ra-queued="">
          <RaIcon name="steps" icons={icons} />
          <span className="ra-composer-what" ref={queuedTip}>
            {labels.queuedPrefix} <span className="ra-composer-msg">“{queuePreview(queued)}”</span>
          </span>
          {sending ? (
            <span className="ra-composer-when">{labels.queuedWaiting}</span>
          ) : (
            <RaButton variant="primary" onClick={sendNow}>
              {labels.sendNow}
            </RaButton>
          )}
          <RaButton variant="ghost" aria-label={labels.clearQueued} onClick={clearQueued}>
            {labels.clear}
          </RaButton>
        </div>
      ) : null}
      <div
        {...rest}
        className={`ra-composer-box${dropping ? " dropping" : ""} ${boxClass}`.trim()}
        data-ra-composer-box=""
        data-ra-menu-keep=""
        onDragOver={onDragOver}
        onDragLeave={() => setDropping(false)}
        onDrop={onDrop}
      >
        {leading}
        {attachments}
        {banner}
        <div className="ra-composer-field">
          {hasMarks && highlights ? (
            <div className="ra-composer-mirror" ref={mirrorRef} aria-hidden="true" data-ra-composer-highlights="">
              {highlights.map((p, i) => (p.mark ? <mark key={i}>{p.text}</mark> : <React.Fragment key={i}>{p.text}</React.Fragment>))}{" "}
            </div>
          ) : null}
          <textarea
            ref={setTextareaRef}
            aria-label={labels.input}
            aria-describedby={describedBy}
            aria-controls={menuOpen ? menuBase : undefined}
            aria-activedescendant={menuOpen ? menuOptionId(menuBase, menuIndex) : undefined}
            placeholder={sending ? labels.placeholderRunning : labels.placeholder}
            rows={rows}
            value={text}
            onKeyDown={onKey}
            onChange={(e) => setText(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onKeyUp={syncCaret}
            onClick={syncCaret}
            onSelect={syncCaret}
            onFocus={syncCaret}
            onScroll={syncScroll}
            onPaste={onPaste}
            data-ra-composer-input=""
            data-ra-menu-keep=""
          />
        </div>
        {belowField}
        <div className="ra-composer-foot">
          {footerStart}
          <span className="ra-composer-hint">
            {hint ?? (
              <>
                {showCommandHint ? (
                  <>
                    <kbd>/</kbd> {labels.commandsHint}
                  </>
                ) : null}
                {sending ? (
                  <>
                    <kbd>Enter</kbd> {labels.enterQueue} <kbd>Esc</kbd> {labels.clearHint}
                  </>
                ) : (
                  <>
                    <kbd>Enter</kbd> {labels.enterSend} <kbd>Shift Enter</kbd> {labels.newLine}
                  </>
                )}
              </>
            )}
          </span>
          {actions}
          <button
            type="button"
            ref={sendTip}
            className={`ra-composer-send${action === "stop" ? " stop" : ""}${action === "queue" ? " queue" : ""}`}
            disabled={busy || (action === "send" && !hasText)}
            aria-busy={busy}
            aria-label={label}
            data-ra-send=""
            data-action={action}
            onClick={press}
          >
            {busy && busyText ? (
              <>
                <RaIcon name="clock" icons={icons} />
                <span>{busyText}</span>
              </>
            ) : action === "stop" ? (
              <RaIcon name="stop" icons={icons} />
            ) : action === "queue" ? (
              <>
                <RaIcon name="clock" icons={icons} />
                <span>{labels.queueShort}</span>
              </>
            ) : (
              <RaIcon name="send" icons={icons} />
            )}
          </button>
          {trailing}
        </div>
      </div>
      {menuOpen && menuItems ? (
        <SlashMenu
          id={menuBase}
          items={menuItems}
          selected={menuIndex}
          header={menuHeader}
          label={labels.menu}
          icons={icons}
          empty={emptyMenu}
          keepSelector={menuKeepSelector}
          onHover={(i) => (ctl ? ctl.hover(i) : onMenuHover?.(i))}
          onDismiss={() => (ctl ? ctl.dismissMenu() : onMenuDismiss?.())}
        />
      ) : null}
    </div>
  );
}
