import { defineComponent, h, onUpdated, ref, type PropType, type VNode } from "vue";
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
import { DEFAULT_COMPOSER_LABELS, type ComposerLabels } from "@reactive-agents/ui-core";
import type { IconRegistry } from "./icons.js";
import { RaButton, RaIcon } from "./primitives.js";
import { SlashMenu, type SlashMenuHeader } from "./SlashMenu.js";
import { withTooltip } from "./Tooltip.js";
import { componentUid, listenerPresence, useStoreRef } from "./utils.js";

/** A piece of text drawn behind the textarea; marked pieces get the highlight. */
export interface ComposerHighlight {
  readonly text: string;
  readonly mark: boolean;
}

/**
 * A chat input: a textarea with a send / queue / stop button, a queued-message strip, an optional
 * slash menu, file drop and paste, and a highlight layer for recognised tokens. It makes no
 * request and owns no app state; the key rules, queue rules and command rules come from ui-core
 * (`composerKeyAction`, `queueMessage`, `createComposer`).
 *
 * Two ways to drive it.
 * - Drop in: pass `composer` (from ui-core `createComposer`). The controller owns the text, the
 *   queued message, the menu and the key handling; the component renders it and forwards events.
 * - Controlled: pass `modelValue` (use `v-model`), `sending`, `queued`, `sendAction` and the menu
 *   state (`menuOpen`, `menuIndex`, `menuItems`), and handle `submit`, `stop`, `menuMove`,
 *   `menuPick`, `menuClose`, `clearQueued`, `sendQueuedNow`. Use this when the app already keeps
 *   that state.
 *
 * Slots: `leading` (top of the box), `attachments` (chips and pickers above the text), `banner`
 * (a notice above the text), `belowField` (a note under the text), `footerStart`, `hint` (replaces
 * the key hints), `actions` (footer controls before the send button), `trailing` (after it) and
 * `emptyMenu` (shown in the menu when it has no rows).
 *
 * Customize: `--ra-*` variables (`--ra-surface`, `--ra-border-strong`, `--ra-accent`,
 * `--ra-accent-fill`, `--ra-radius-panel`, `--ra-text-md`, `--ra-lh-read`, `--ra-composer-width`,
 * `--ra-z-menu`); `class` (the wrapper), `boxClass` and other attributes (the box); the `icons`
 * registry; every visible string through `labels`. Hooks: `data-ra-composer`,
 * `data-ra-composer-box`, `data-ra-composer-input`, `data-ra-send` (with `data-action`),
 * `data-ra-queued`, `data-ra-menu-keep` (a press here never counts as "outside" the menu).
 *
 * Expose: `inputEl` (the textarea) and `focus()`.
 */
export const Composer = defineComponent({
  name: "RaComposer",
  inheritAttrs: false,
  props: {
    /** Drive the composer from a ui-core controller (drop-in mode). */
    composer: { type: Object as PropType<ComposerController | undefined>, default: undefined },
    /** Controlled mode: the text (`v-model`). */
    modelValue: { type: String, default: "" },
    /** Caret offset in the text, kept in sync on input, click and key moves (`v-model:caret`). */
    caret: { type: Number, default: 0 },
    /** Controlled mode: a run is going. */
    sending: { type: Boolean, default: false },
    /** Controlled mode: the message parked until the run ends. */
    queued: { type: String as PropType<string | null>, default: null },
    /** What the send button does; default: stop for an empty input while running, queue for text while running, else send. */
    sendAction: { type: String as PropType<"send" | "queue" | "stop" | undefined>, default: undefined },
    /** The send button waits for the server (a stop in flight): inert. Shows `busyText` when given. */
    busy: { type: Boolean, default: false },
    /** Text shown on the busy send button (with a clock icon). */
    busyText: { type: String, default: undefined },
    /** Overrides the send button's accessible name and tooltip. */
    sendLabel: { type: String, default: undefined },
    /** Controlled mode: a menu is open and owns Arrow, Tab, Enter and Escape. */
    menuOpen: { type: Boolean, default: false },
    /** Controlled mode: the highlighted menu row. */
    menuIndex: { type: Number, default: 0 },
    /** Controlled mode: Enter sends even with the menu open (the typed command is already complete). */
    enterSends: { type: Boolean, default: false },
    /** Controlled mode: rows to render in the menu inside this component. Omit to render a `SlashMenu` yourself. */
    menuItems: { type: Array as PropType<readonly SlashMenuItem[] | undefined>, default: undefined },
    /** A Back row for a command's panel. */
    menuHeader: { type: Object as PropType<SlashMenuHeader | undefined>, default: undefined },
    /** Base id of the menu (rows are `<id>-opt-<n>`); default derived. Set it when you render the `SlashMenu` yourself. */
    menuId: { type: String, default: undefined },
    /** Selector of elements outside the box whose presses do not dismiss the menu. */
    menuKeepSelector: { type: String, default: undefined },
    /** Text pieces to draw behind the textarea; marked pieces get the highlight. Must concatenate to the text. */
    highlights: { type: Array as PropType<readonly ComposerHighlight[] | undefined>, default: undefined },
    /** Id of an element that describes the input (a note for assistive tech). */
    describedBy: { type: String, default: undefined },
    /** Show the "/ commands" hint. Default: true when a controller or a menu is present. */
    commandHint: { type: Boolean as PropType<boolean | undefined>, default: undefined },
    /** Runs first on every key press; return true when it handled the key (the default is prevented, nothing else runs). */
    shortcut: { type: Function as PropType<(e: KeyboardEvent) => boolean>, default: undefined },
    /** The host's tooltip switch for the send button and the queued preview (see `Tooltip`'s `enabled`). Default on. */
    tooltipEnabled: { type: [Boolean, Function] as PropType<boolean | (() => boolean)>, default: true },
    /** Visible strings (any subset). */
    labels: { type: Object as PropType<Partial<ComposerLabels> | undefined>, default: undefined },
    rows: { type: Number, default: 3 },
    /** Registry that wins over the provided one. */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
    /** Class of the box. */
    boxClass: { type: String, default: "" },
  },
  emits: {
    "update:modelValue": (_text: string) => true,
    "update:caret": (_at: number) => true,
    submit: () => true,
    stop: () => true,
    menuMove: (_delta: 1 | -1) => true,
    menuPick: (_via: "tab" | "enter") => true,
    menuClose: () => true,
    clearQueued: () => true,
    sendQueuedNow: () => true,
    menuHover: (_index: number) => true,
    menuDismiss: () => true,
    /** Files dropped on the box or pasted into it. */
    files: (_files: File[]) => true,
  },
  setup(props, { emit, slots, attrs, expose }) {
    const has = listenerPresence();
    const uid = componentUid("ra-composer");
    const inputEl = ref<HTMLTextAreaElement | null>(null);
    const mirrorEl = ref<HTMLDivElement | null>(null);
    const dropping = ref(false);
    // Drop-in mode: mirror the controller's state (seeded, so a server render shows it too).
    const snap = useStoreRef<ComposerState>(() => props.composer, props.composer?.getState());

    const syncScroll = (): void => {
      if (mirrorEl.value && inputEl.value) mirrorEl.value.scrollTop = inputEl.value.scrollTop;
    };
    onUpdated(syncScroll);
    expose({ inputEl, focus: () => inputEl.value?.focus() });

    const hasFiles = (dt: DataTransfer | null): boolean => dt !== null && Array.from(dt.types).includes("Files");

    return (): VNode => {
      const composer = props.composer;
      const live = composer !== undefined && snap.value !== undefined ? snap.value : undefined;
      const labels = { ...DEFAULT_COMPOSER_LABELS, ...props.labels };
      const text = live ? live.text : props.modelValue;
      const sending = live ? live.sending : props.sending;
      const queued = live ? live.queued : props.queued;
      const ctlMenu = live && composer ? composer.menu() : undefined;
      const menuOpen = ctlMenu ? ctlMenu.open : props.menuOpen;
      const menuIndex = ctlMenu ? ctlMenu.index : props.menuIndex;
      const menuItems = ctlMenu ? ctlMenu.items : props.menuItems;
      const hasText = text.trim() !== "";
      const action = live && composer ? composer.sendAction() : (props.sendAction ?? composerAction({ sending, hasText }));
      const menuBase = props.menuId ?? `${uid}-menu`;
      const showCommandHint = props.commandHint ?? (composer !== undefined || props.menuItems !== undefined);
      const label = props.sendLabel ?? (action === "stop" ? labels.stop : action === "queue" ? labels.queue : labels.send);
      const tip = action === "queue" ? labels.queueTip : label;
      const acceptsFiles = has("files");

      const setText = (next: string, at: number): void => {
        if (composer) composer.setText(next, at);
        else {
          emit("update:modelValue", next);
          emit("update:caret", at);
        }
      };
      const syncCaret = (): void => {
        const el = inputEl.value;
        if (!el) return;
        const at = el.selectionStart ?? text.length;
        if (composer) composer.setCaret(at);
        else emit("update:caret", at);
      };
      const onKey = (e: KeyboardEvent): void => {
        if (props.shortcut?.(e) === true) {
          e.preventDefault();
          return;
        }
        if (composer) {
          if (composer.keydown(e).handled) e.preventDefault();
          return;
        }
        const k = composerKeyAction(e, { menuOpen, enterSends: props.enterSends, hasQueued: queued !== null });
        if (composerKeyHandled(k)) e.preventDefault();
        if (k.kind === "menu-move") emit("menuMove", k.delta);
        else if (k.kind === "menu-pick") emit("menuPick", k.via);
        else if (k.kind === "menu-close") emit("menuClose");
        else if (k.kind === "clear-queued") emit("clearQueued");
        else if (k.kind === "submit") emit("submit");
      };
      const press = (): void => {
        if (composer) {
          if (action === "stop") composer.stop();
          else void composer.submit();
          return;
        }
        if (action === "stop") emit("stop");
        else emit("submit");
      };
      const sendNow = (): void => (composer ? composer.sendQueuedNow() : emit("sendQueuedNow"));
      const clearQueued = (): void => (composer ? composer.clearQueued() : emit("clearQueued"));
      const onDragOver = (e: DragEvent): void => {
        if (!acceptsFiles || !hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        dropping.value = true;
      };
      const onDrop = (e: DragEvent): void => {
        dropping.value = false;
        if (!acceptsFiles || !hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        emit("files", Array.from(e.dataTransfer?.files ?? []));
      };
      const onPaste = (e: ClipboardEvent): void => {
        const files = Array.from(e.clipboardData?.files ?? []);
        if (!acceptsFiles || files.length === 0) return;
        // A copied file or screenshot has no text worth pasting; keep any text the clipboard also carries.
        if (!e.clipboardData?.getData("text/plain")) e.preventDefault();
        emit("files", files);
      };

      const { class: wrapClass, style: wrapStyle, ...boxAttrs } = attrs;
      const hasMarks = props.highlights?.some((p) => p.mark) === true;

      const queuedStrip =
        queued !== null
          ? h("div", { class: "ra-queued", "data-ra-queued": "" }, [
              h(RaIcon, { name: "steps", icons: props.icons }),
              withTooltip(
                h("span", { class: "ra-queued-what" }, [`${labels.queuedPrefix} `, h("span", { class: "ra-queued-msg" }, `“${queuePreview(queued)}”`)]),
                { text: queued, enabled: props.tooltipEnabled },
              ),
              sending
                ? h("span", { class: "ra-queued-when" }, labels.queuedWaiting)
                : h(RaButton, { variant: "primary", onClick: sendNow }, () => labels.sendNow),
              h(RaButton, { variant: "ghost", "aria-label": labels.clearQueued, onClick: clearQueued }, () => labels.clear),
            ])
          : null;

      const sendInner = props.busy && props.busyText
        ? [h(RaIcon, { name: "clock", icons: props.icons }), h("span", props.busyText)]
        : action === "stop"
          ? [h(RaIcon, { name: "stop", icons: props.icons })]
          : action === "queue"
            ? [h(RaIcon, { name: "clock", icons: props.icons }), h("span", labels.queueShort)]
            : [h(RaIcon, { name: "send", icons: props.icons })];

      const sendButton = withTooltip(
        h(
          "button",
          {
            type: "button",
            class: ["ra-send", action === "stop" && "ra-send-stop", action === "queue" && "ra-send-queue"],
            disabled: props.busy || (action === "send" && !hasText),
            "aria-busy": props.busy ? "true" : "false",
            "aria-label": label,
            "data-ra-send": "",
            "data-action": action,
            onClick: press,
          },
          sendInner,
        ),
        { text: tip, enabled: props.tooltipEnabled },
      );

      const box = h(
        "div",
        {
          ...boxAttrs,
          class: ["ra-box", props.boxClass, dropping.value && "ra-dropping"],
          "data-ra-composer-box": "",
          "data-ra-menu-keep": "",
          onDragover: onDragOver,
          onDragleave: () => (dropping.value = false),
          onDrop,
        },
        [
          slots.leading?.(),
          slots.attachments?.(),
          slots.banner?.(),
          h("div", { class: "ra-composer-field" }, [
            hasMarks && props.highlights
              ? h(
                  "div",
                  { class: "ra-mirror", ref: mirrorEl, "aria-hidden": "true", "data-ra-composer-highlights": "" },
                  [...props.highlights.map((p, i) => (p.mark ? h("mark", { key: i }, p.text) : p.text)), " "],
                )
              : null,
            h("textarea", {
              ref: inputEl,
              "aria-label": labels.input,
              "aria-describedby": props.describedBy,
              "aria-controls": menuOpen ? menuBase : undefined,
              "aria-activedescendant": menuOpen ? menuOptionId(menuBase, menuIndex) : undefined,
              placeholder: sending ? labels.placeholderRunning : labels.placeholder,
              rows: props.rows,
              value: text,
              onKeydown: onKey,
              onInput: (e: Event) => {
                const el = e.target;
                if (el instanceof HTMLTextAreaElement) setText(el.value, el.selectionStart ?? el.value.length);
              },
              onKeyup: syncCaret,
              onClick: syncCaret,
              onSelect: syncCaret,
              onFocus: syncCaret,
              onScroll: syncScroll,
              onPaste,
              "data-ra-composer-input": "",
              "data-ra-menu-keep": "",
            }),
          ]),
          slots.belowField?.(),
          h("div", { class: "ra-composer-foot" }, [
            slots.footerStart?.(),
            h(
              "span",
              { class: "ra-composer-hint" },
              slots.hint
                ? slots.hint()
                : [
                    showCommandHint ? [h("kbd", { class: "ra-kbd" }, "/"), ` ${labels.commandsHint} `] : null,
                    sending
                      ? [h("kbd", { class: "ra-kbd" }, "Enter"), ` ${labels.enterQueue} `, h("kbd", { class: "ra-kbd" }, "Esc"), ` ${labels.clearHint}`]
                      : [h("kbd", { class: "ra-kbd" }, "Enter"), ` ${labels.enterSend} `, h("kbd", { class: "ra-kbd" }, "Shift Enter"), ` ${labels.newLine}`],
                  ],
            ),
            slots.actions?.(),
            sendButton,
            slots.trailing?.(),
          ]),
        ],
      );

      return h("div", { class: ["ra-composer-wrap", wrapClass], style: wrapStyle, "data-ra-composer": "" }, [
        queuedStrip,
        box,
        menuOpen && menuItems
          ? h(
              SlashMenu,
              {
                id: menuBase,
                items: menuItems,
                selected: menuIndex,
                header: props.menuHeader,
                label: labels.menu,
                icons: props.icons,
                keepSelector: props.menuKeepSelector,
                onHover: (i: number) => (composer ? composer.hover(i) : emit("menuHover", i)),
                onDismiss: () => (composer ? composer.dismissMenu() : emit("menuDismiss")),
              },
              slots.emptyMenu ? { empty: () => slots.emptyMenu?.() } : undefined,
            )
          : null,
      ]);
    };
  },
});
