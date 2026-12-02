/**
 * A framework-free chat composer controller. It holds the text, caret, queued message and menu
 * highlight, and turns key presses and sends into callbacks: `onSend` for a chat message,
 * `onCommand` for a slash command, `onStop` for the stop button. A host UI (the Svelte `Composer`,
 * or any other) renders `getState()` / `menu()` and forwards events. No DOM, no request, no timers.
 *
 * Rules it applies (each is also exported on its own): a typed message during a run is queued and
 * sent when the run ends normally (`queue.ts`); Enter, Tab, Arrow and Escape keys (`composer-keys.ts`);
 * `/cmd args` parsing and ranking (`slash-commands.ts`).
 */
import { composerKeyAction, composerKeyHandled, type ComposerKeyAction, type ComposerKeyEvent } from "./composer-keys.js";
import { composerAction, queueMessage, queuedAfterRun, type QueuedMessage } from "./queue.js";
import { clampMenuIndex, keepsMenuOpen, moveMenuIndex, type SlashMenuItem } from "./slash-menu.js";
import {
  commandInsertText,
  commandWantsArg,
  createSlashRegistry,
  type ParsedSlash,
  type SlashCommand,
  type SlashRegistry,
} from "./slash-commands.js";

/** What the controller holds. Immutable snapshots: a new object per change. */
export interface ComposerState {
  /** The text in the input. */
  readonly text: string;
  /** Caret offset in `text`. */
  readonly caret: number;
  /** A run is going: Enter queues, an empty input offers stop. */
  readonly sending: boolean;
  /** The message parked until the run ends, or `null`. */
  readonly queued: QueuedMessage;
  /** Highlighted menu row (raw; use `menu().index` for the clamped one). */
  readonly menuIndex: number;
  /** The user closed the menu; it stays shut until they type again. */
  readonly menuDismissed: boolean;
}

/** What `menu()` returns. */
export interface ComposerMenu {
  readonly open: boolean;
  readonly items: readonly SlashMenuItem[];
  /** The highlighted row, kept inside `items`. */
  readonly index: number;
  /** The parsed slash input the rows belong to, or `null` when the text is not a command. */
  readonly slash: ParsedSlash | null;
}

/** Context passed to a custom `menuItems` builder. */
export interface ComposerMenuContext<C extends SlashCommand> {
  readonly slash: ParsedSlash;
  /** The command named by the input, once it is exact. */
  readonly command: C | undefined;
  /** Rows for the typed word, best first (the default list). */
  readonly matches: readonly C[];
  readonly state: ComposerState;
  /** Put text in the input (caret at the end unless given). */
  readonly setText: (text: string, caret?: number) => void;
  /** Run a command now, as if typed in full. */
  readonly runCommand: (command: C, arg: string) => void | Promise<void>;
}

/** How to build a composer controller. */
export interface ComposerOptions<C extends SlashCommand = SlashCommand> {
  /** The app's commands (a list, or a registry from `createSlashRegistry`). Empty: no slash menu. */
  readonly commands?: readonly C[] | SlashRegistry<C>;
  /** A chat message was submitted (its text is trimmed and non-empty). */
  readonly onSend: (text: string) => void | Promise<void>;
  /** A slash command was submitted or chosen. `arg` is what followed it. */
  readonly onCommand?: (command: C, arg: string) => void | Promise<void>;
  /** A `/word` that names no command was submitted. Default: it is sent as a message. */
  readonly onUnknownCommand?: (parsed: ParsedSlash, text: string) => void;
  /** The stop button (an empty input while a run goes). */
  readonly onStop?: () => void;
  /** Commands that run right away during a run instead of queueing (settings-only commands). */
  readonly runsDuringRun?: (command: C) => boolean;
  /**
   * Rows of the open menu. Default: the commands matching the typed word, and no rows once an
   * argument is being typed. Supply this to offer a second-level picker (`/model <partial>`).
   */
  readonly menuItems?: (ctx: ComposerMenuContext<C>) => readonly SlashMenuItem[];
  /** The input's first state. */
  readonly initialText?: string;
}

/** The controller. */
export interface Composer<C extends SlashCommand = SlashCommand> {
  readonly getState: () => ComposerState;
  /** Store contract: `fn` runs now and after every change; returns the unsubscribe. */
  readonly subscribe: (fn: (state: ComposerState) => void) => () => void;
  /** The text changed (typing, paste, a pick). Typing a new command word or argument resets the highlight and reopens the menu. */
  readonly setText: (text: string, caret?: number) => void;
  /** The caret moved without the text changing. */
  readonly setCaret: (caret: number) => void;
  /** A run started (`true`) or ended (`false`). On a normal end the queued message is sent. `aborted` says the run was stopped or failed: the message stays queued. */
  readonly setSending: (sending: boolean, aborted?: boolean) => void;
  /** Enter, or the send button when `sendAction()` is `send` or `queue`. */
  readonly submit: () => Promise<void>;
  /** The stop button. Marks the run as stopped by the user, then calls `onStop`. */
  readonly stop: () => void;
  /** What the send button does now. */
  readonly sendAction: () => "send" | "stop" | "queue";
  /** Send the queued message now (the run has ended, or the user insists). */
  readonly sendQueuedNow: () => void;
  /** Drop the queued message. */
  readonly clearQueued: () => void;
  /** The open menu, derived from the text. */
  readonly menu: () => ComposerMenu;
  /** Move the highlight (mouse hover). */
  readonly hover: (index: number) => void;
  /** Close the menu until the user types again. */
  readonly dismissMenu: () => void;
  /** Choose a row (click). Multi rows keep the menu open. */
  readonly choose: (index: number) => void;
  /**
   * A key press in the input. Returns what it decided and whether the host must call
   * `preventDefault`; the controller has already done the work.
   */
  readonly keydown: (e: ComposerKeyEvent) => { readonly action: ComposerKeyAction; readonly handled: boolean };
}

const isRegistry = <C extends SlashCommand>(c: readonly C[] | SlashRegistry<C>): c is SlashRegistry<C> => "resolve" in c;

/** Build a composer controller. */
export function createComposer<C extends SlashCommand = SlashCommand>(options: ComposerOptions<C>): Composer<C> {
  const given: readonly C[] | SlashRegistry<C> = options.commands ?? [];
  const registry: SlashRegistry<C> = isRegistry(given) ? given : createSlashRegistry(given);
  const initial = options.initialText ?? "";
  let state: ComposerState = { text: initial, caret: initial.length, sending: false, queued: null, menuIndex: 0, menuDismissed: false };
  let stopRequested = false;
  const listeners = new Set<(s: ComposerState) => void>();

  const set = (patch: Partial<ComposerState>): void => {
    state = { ...state, ...patch };
    for (const fn of [...listeners]) fn(state);
  };

  const parsed = (text: string): ParsedSlash | null => registry.parse(text);
  const live = (command: C | undefined): boolean => command !== undefined && options.runsDuringRun?.(command) === true;

  function setText(text: string, caret: number = text.length): void {
    const before = parsed(state.text);
    const after = parsed(text);
    // Only what the user typed resets the menu: the command word or its argument changed.
    const typed = before?.query !== after?.query || before?.arg !== after?.arg;
    set(typed ? { text, caret, menuIndex: 0, menuDismissed: false } : { text, caret });
  }

  async function runCommand(command: C, arg: string): Promise<void> {
    set({ text: "", caret: 0, menuIndex: 0, menuDismissed: false });
    await options.onCommand?.(command, arg);
  }

  /** Default rows: matching commands; choosing one runs it, or completes it when it waits for an argument. */
  function defaultItems(matches: readonly C[], slash: ParsedSlash): readonly SlashMenuItem[] {
    if (slash.hasArg) return [];
    return matches.map((c) => ({
      key: c.name,
      icon: c.icon ?? "bolt",
      label: `/${c.name}`,
      hint: c.arg,
      detail: c.summary,
      run: () => (commandWantsArg(c) ? setText(commandInsertText(c)) : runCommand(c, "")),
      complete: () => setText(commandInsertText(c)),
    }));
  }

  function menu(): ComposerMenu {
    const slash = parsed(state.text);
    if (slash === null) return { open: false, items: [], index: 0, slash: null };
    const command = registry.resolve(slash);
    const ctx: ComposerMenuContext<C> = { slash, command, matches: registry.match(slash.query), state, setText, runCommand };
    const items = options.menuItems ? options.menuItems(ctx) : defaultItems(ctx.matches, slash);
    // During a run the list opens, but a command's own panel only when it runs during a run.
    const allowed = !state.sending || !slash.hasArg || live(command);
    return { open: items.length > 0 && !state.menuDismissed && allowed, items, index: clampMenuIndex(state.menuIndex, items.length), slash };
  }

  async function submit(): Promise<void> {
    const text = state.text.trim();
    if (text === "") return;
    const slash = parsed(text);
    const command = slash ? registry.resolve(slash) : undefined;
    if (state.sending && !live(command)) {
      set({ queued: queueMessage(state.queued, text), text: "", caret: 0 });
      return;
    }
    if (slash && command) return runCommand(command, slash.arg);
    if (slash && options.onUnknownCommand) {
      options.onUnknownCommand(slash, text);
      return;
    }
    set({ text: "", caret: 0 });
    await options.onSend(text);
  }

  function sendQueuedNow(): void {
    const text = state.queued;
    set({ queued: null });
    if (text !== null) void options.onSend(text);
  }

  function choose(index: number, via: "click" | "tab" | "enter" = "click"): void {
    const item = menu().items[index];
    if (!item) return;
    if (via === "tab" && !item.multi) item.complete?.();
    else void item.run();
    if (item.multi === true && !keepsMenuOpen(item, via)) set({ menuDismissed: true });
  }

  return {
    getState: () => state,
    subscribe: (fn) => {
      listeners.add(fn);
      fn(state);
      return () => void listeners.delete(fn);
    },
    setText,
    setCaret: (caret) => set({ caret }),
    setSending: (sending, aborted = false) => {
      const was = state.sending;
      if (sending === was) return;
      set({ sending });
      if (sending) {
        stopRequested = false;
        return;
      }
      const action = queuedAfterRun({ wasSending: was, sending, queued: state.queued, aborted: aborted || stopRequested });
      stopRequested = false;
      if (action === "send") sendQueuedNow();
    },
    submit,
    stop: () => {
      stopRequested = true;
      options.onStop?.();
    },
    sendAction: () => {
      const slash = parsed(state.text.trim());
      return composerAction({ sending: state.sending, hasText: state.text.trim() !== "", configCommand: live(slash ? registry.resolve(slash) : undefined) });
    },
    sendQueuedNow,
    clearQueued: () => set({ queued: null }),
    menu,
    hover: (index) => set({ menuIndex: index }),
    dismissMenu: () => set({ menuDismissed: true }),
    choose: (index) => choose(index),
    keydown: (e) => {
      const m = menu();
      const action = composerKeyAction(e, { menuOpen: m.open, hasQueued: state.queued !== null });
      if (action.kind === "menu-move") set({ menuIndex: moveMenuIndex(m.index, m.items.length, action.delta) });
      else if (action.kind === "menu-pick") choose(m.index, action.via);
      else if (action.kind === "menu-close") set({ menuDismissed: true });
      else if (action.kind === "clear-queued") set({ queued: null });
      else if (action.kind === "submit") void submit();
      return { action, handled: composerKeyHandled(action) };
    },
  };
}
