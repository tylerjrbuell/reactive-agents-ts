/**
 * Toast queue: the rules for a stack of transient notifications, with no DOM and no framework.
 *
 * The pure part (`addToast`, `removeToast`, `removeToastByKey`) is a set of list transitions. The
 * controller (`createToastQueue`) holds the list, schedules each toast's timeout through an
 * injected timer, and exposes the Svelte store contract (`subscribe`), so a binding can use it as
 * a store without an adapter. A toast with `key` replaces any earlier toast with the same key (one
 * toast per run, one approval prompt per request). A toast with `durationMs` of 0 stays until it
 * is dismissed. Rendering lives in the bindings (`Toaster` in `@reactive-agents/svelte/components`).
 */

/** What a toast is about; bindings map each kind to an icon and a colour. */
export type ToastKind = "success" | "error" | "warning" | "info" | "connection";

/** An interactive button inside a toast (for example Approve / Deny). */
export interface ToastButton {
  readonly label: string;
  readonly variant?: "primary" | "danger" | "ghost";
  readonly onClick: () => void | Promise<void>;
  /** Dismiss the toast once `onClick` settles (default true). */
  readonly closeOnClick?: boolean;
}

/** A toast link: shown under the message; following it dismisses the toast. */
export interface ToastAction {
  readonly label: string;
  readonly href: string;
}

/** One toast on the stack. */
export interface Toast {
  readonly id: string;
  readonly kind: ToastKind;
  readonly title: string;
  readonly message?: string | undefined;
  /** Milliseconds until it dismisses itself; 0 keeps it until dismissed. */
  readonly durationMs: number;
  readonly action?: ToastAction | undefined;
  readonly buttons?: readonly ToastButton[] | undefined;
  /** Stable key: a later toast with the same key replaces this one. */
  readonly key?: string | undefined;
}

/** A toast before it gets an id. */
export type NewToast = Omit<Toast, "id">;

/** How long each kind stays by default (ms). Prompts are sticky. */
export const TOAST_DURATIONS_MS = {
  success: 4000,
  error: 7000,
  warning: 5000,
  info: 4000,
  connection: 5000,
  prompt: 0,
} as const;

/** The list after adding `toast` under `id`; an earlier toast with the same `key` is dropped. */
export function addToast(list: readonly Toast[], toast: NewToast, id: string): readonly Toast[] {
  const base = toast.key ? list.filter((t) => t.key !== toast.key) : list;
  return [...base, { ...toast, id }];
}

/** The list without the toast `id`. */
export function removeToast(list: readonly Toast[], id: string): readonly Toast[] {
  return list.filter((t) => t.id !== id);
}

/** The list without any toast carrying `key`. */
export function removeToastByKey(list: readonly Toast[], key: string): readonly Toast[] {
  return list.filter((t) => t.key !== key);
}

/** Options for {@link createToastQueue}. Each defaults to the platform's; tests inject their own. */
export interface ToastQueueOptions {
  /** Schedule `run` after `ms`; returns a handle for `clearTimer`. */
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  /** Cancel a handle from `setTimer`. */
  readonly clearTimer?: (handle: unknown) => void;
  /** A new unique toast id. */
  readonly newId?: () => string;
  /** The clock in ms, used to keep the time left when the countdown pauses (default `Date.now`). */
  readonly now?: () => number;
  /** How many toasts show at once (default {@link DEFAULT_MAX_VISIBLE_TOASTS}); later ones wait their turn. */
  readonly maxVisible?: number;
}

/** How many toasts show at once by default; the rest wait until one leaves. */
export const DEFAULT_MAX_VISIBLE_TOASTS = 3;

/** A toast that never waits for a slot: sticky (no timeout, such as an approval prompt) or an error. */
const showsAtOnce = (t: Toast): boolean => t.durationMs <= 0 || t.kind === "error";

/**
 * The toasts that show now: sticky toasts and errors always, plus the oldest `max` of the rest.
 * Later timed toasts wait, and their countdown starts when they show. Order is kept.
 */
export function visibleToasts(list: readonly Toast[], max: number): readonly Toast[] {
  let timed = 0;
  const slots = Math.max(0, max);
  const shown = list.filter((t) => showsAtOnce(t) || (timed += 1) <= slots);
  return shown.length === list.length ? list : shown;
}

/** Where a toast stack is held still: the pointer is over it, or focus is inside it. */
export type PauseSource = "hover" | "focus";

/**
 * Pauses a queue while any {@link PauseSource} holds it and resumes when none does, so hovering
 * and focusing at once do not resume early. Bindings call `set` from their pointer and focus events.
 */
export function createPauseGate(target: { pause(): void; resume(): void }): { set(source: PauseSource, on: boolean): void } {
  const held = new Set<PauseSource>();
  return {
    set(source, on) {
      const was = held.size > 0;
      if (on) held.add(source);
      else held.delete(source);
      const now = held.size > 0;
      if (now && !was) target.pause();
      else if (!now && was) target.resume();
    },
  };
}

/** The toast queue: a store of the stack plus the helpers that add to it. */
export interface ToastQueue {
  /** Svelte store contract: calls `run` now and on every change; returns the unsubscribe. */
  subscribe(run: (toasts: readonly Toast[]) => void): () => void;
  /** The current stack, including toasts still waiting for a free slot (see `maxVisible`). */
  get(): readonly Toast[];
  /** How many toasts show at once; render `visibleToasts(stack, maxVisible)`. */
  readonly maxVisible: number;
  /** Hold every countdown (pointer over the stack, focus inside it). Idempotent. */
  pause(): void;
  /** Continue the countdowns with the time each had left. Idempotent. */
  resume(): void;
  /** Add a toast; returns its id. */
  add(toast: NewToast): string;
  /** Dismiss one toast. */
  remove(id: string): void;
  /** Dismiss any toast carrying `key` (for example an approval resolved elsewhere). */
  removeByKey(key: string): void;
  /** Interactive prompt (sticky by default) with callback buttons. */
  prompt(opts: {
    kind?: ToastKind;
    title: string;
    message?: string;
    buttons: readonly ToastButton[];
    durationMs?: number;
    key?: string;
  }): string;
  /** `key`: a later toast with the same key replaces this one. */
  success(title: string, message?: string, action?: ToastAction, key?: string): string;
  /** `key`: a later toast with the same key replaces this one. */
  error(title: string, message?: string, action?: ToastAction, key?: string): string;
  warning(title: string, message?: string): string;
  /** `key`: a later toast with the same key replaces this one. */
  info(title: string, message?: string, action?: ToastAction, key?: string): string;
  connection(title: string, message?: string, action?: ToastAction): string;
  /** A toast that stays until dismissed. */
  permanent(kind: ToastKind, title: string, message?: string): string;
}

let counter = 0;
const defaultId = (): string => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `toast-${(counter += 1)}`);

/** Create a toast queue. Timeouts cancel when a toast is dismissed or replaced. */
export function createToastQueue(options: ToastQueueOptions = {}): ToastQueue {
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const newId = options.newId ?? defaultId;
  const now = options.now ?? Date.now;
  const maxVisible = Math.max(1, options.maxVisible ?? DEFAULT_MAX_VISIBLE_TOASTS);

  let list: readonly Toast[] = [];
  let paused = false;
  const subscribers = new Set<(toasts: readonly Toast[]) => void>();
  /** Running countdowns: the timer handle and when it ends. */
  const timers = new Map<string, { handle: unknown; endsAt: number }>();
  /** Time left on a countdown that was paused. */
  const left = new Map<string, number>();

  const remove = (id: string): void => publish(removeToast(list, id));

  /** Start the countdown of every visible toast that has none, unless paused. */
  const startTimers = (): void => {
    if (paused) return;
    for (const t of visibleToasts(list, maxVisible)) {
      if (t.durationMs <= 0 || timers.has(t.id)) continue;
      const ms = left.get(t.id) ?? t.durationMs;
      left.delete(t.id);
      timers.set(t.id, { handle: setTimer(() => remove(t.id), ms), endsAt: now() + ms });
    }
  };

  function publish(next: readonly Toast[]): void {
    for (const [id, t] of timers) {
      if (!next.some((x) => x.id === id)) {
        clearTimer(t.handle);
        timers.delete(id);
      }
    }
    for (const id of left.keys()) if (!next.some((x) => x.id === id)) left.delete(id);
    list = next;
    startTimers();
    for (const run of [...subscribers]) run(list);
  }

  const add = (toast: NewToast): string => {
    const id = newId();
    publish(addToast(list, toast, id));
    return id;
  };

  return {
    maxVisible,
    pause() {
      if (paused) return;
      paused = true;
      for (const [id, t] of timers) {
        clearTimer(t.handle);
        left.set(id, Math.max(0, t.endsAt - now()));
      }
      timers.clear();
    },
    resume() {
      if (!paused) return;
      paused = false;
      startTimers();
    },
    subscribe(run) {
      subscribers.add(run);
      run(list);
      return () => {
        subscribers.delete(run);
      };
    },
    get: () => list,
    add,
    remove,
    removeByKey: (key) => publish(removeToastByKey(list, key)),
    prompt: (o) =>
      add({ kind: o.kind ?? "warning", title: o.title, message: o.message, durationMs: o.durationMs ?? TOAST_DURATIONS_MS.prompt, buttons: o.buttons, key: o.key }),
    success: (title, message, action, key) => add({ kind: "success", title, message, durationMs: TOAST_DURATIONS_MS.success, action, key }),
    error: (title, message, action, key) => add({ kind: "error", title, message, durationMs: TOAST_DURATIONS_MS.error, action, key }),
    warning: (title, message) => add({ kind: "warning", title, message, durationMs: TOAST_DURATIONS_MS.warning }),
    info: (title, message, action, key) => add({ kind: "info", title, message, durationMs: TOAST_DURATIONS_MS.info, action, key }),
    connection: (title, message, action) => add({ kind: "connection", title, message, durationMs: TOAST_DURATIONS_MS.connection, action }),
    permanent: (kind, title, message) => add({ kind, title, message, durationMs: 0 }),
  };
}
