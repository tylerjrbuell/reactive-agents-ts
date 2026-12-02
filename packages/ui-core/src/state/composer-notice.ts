/**
 * Composer notice: one slim message tied to the composer, with no DOM and no framework.
 *
 * Feedback about the composer itself ("Draft replaced - Restore", "Prompt saved") belongs on the
 * composer, not in the global toast stack, where it can sit over the Send button. The notice holds
 * at most one message (a newer one replaces the older), clears itself after `ttlMs`, and exposes the
 * Svelte store contract (`subscribe`). A binding renders it as a strip attached to the composer
 * (`ComposerNotice` in `@reactive-agents/svelte/components`).
 */

/** How long a notice stays by default (ms); long enough to read a short message and press its action. */
export const COMPOSER_NOTICE_TTL_MS = 8000;

/** The one button on a notice (for example Restore or Undo). */
export interface ComposerNoticeAction {
  readonly label: string;
  readonly onClick: () => void | Promise<void>;
}

/** A notice before it gets an id. */
export interface NewComposerNotice {
  readonly message: string;
  readonly action?: ComposerNoticeAction | undefined;
  /** Milliseconds until it clears itself (default {@link COMPOSER_NOTICE_TTL_MS}); 0 keeps it until dismissed. */
  readonly ttlMs?: number | undefined;
}

/** The notice on show. */
export interface ComposerNoticeState {
  readonly id: string;
  readonly message: string;
  readonly action?: ComposerNoticeAction | undefined;
}

/** Options for {@link createComposerNotice}; tests inject their own timers and ids. */
export interface ComposerNoticeOptions {
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly newId?: () => string;
}

/** The composer notice controller: a store of the current notice (or `null`). */
export interface ComposerNoticeStore {
  /** Svelte store contract: calls `run` now and on every change; returns the unsubscribe. */
  subscribe(run: (notice: ComposerNoticeState | null) => void): () => void;
  /** The notice on show, or `null`. */
  get(): ComposerNoticeState | null;
  /** Show a notice, replacing any earlier one; returns its id. */
  show(notice: NewComposerNotice): string;
  /** Clear the notice. With an `id`, clear it only if that notice is still the one on show. */
  dismiss(id?: string): void;
  /**
   * Run the action of notice `id`, then clear it. An action that shows a new notice (a swap that
   * offers its own undo) keeps that new one.
   */
  runAction(id: string): void;
}

let counter = 0;
const defaultId = (): string => `composer-notice-${(counter += 1)}`;

/** Create a composer notice. The timeout cancels when the notice is dismissed or replaced. */
export function createComposerNotice(options: ComposerNoticeOptions = {}): ComposerNoticeStore {
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const newId = options.newId ?? defaultId;

  let current: ComposerNoticeState | null = null;
  let timer: unknown;
  let hasTimer = false;
  const subscribers = new Set<(n: ComposerNoticeState | null) => void>();

  const publish = (next: ComposerNoticeState | null): void => {
    if (hasTimer) {
      clearTimer(timer);
      hasTimer = false;
    }
    current = next;
    for (const run of [...subscribers]) run(current);
  };

  const dismiss = (id?: string): void => {
    if (id !== undefined && current?.id !== id) return;
    if (current === null) return;
    publish(null);
  };

  return {
    subscribe(run) {
      subscribers.add(run);
      run(current);
      return () => {
        subscribers.delete(run);
      };
    },
    get: () => current,
    show(notice) {
      const id = newId();
      publish({ id, message: notice.message, action: notice.action });
      const ttl = notice.ttlMs ?? COMPOSER_NOTICE_TTL_MS;
      if (ttl > 0) {
        timer = setTimer(() => dismiss(id), ttl);
        hasTimer = true;
      }
      return id;
    },
    dismiss,
    runAction(id) {
      const n = current;
      if (n === null || n.id !== id || n.action === undefined) return;
      const done = n.action.onClick();
      const clear = (): void => dismiss(id);
      if (done instanceof Promise) void done.then(clear, clear);
      else clear();
    },
  };
}
