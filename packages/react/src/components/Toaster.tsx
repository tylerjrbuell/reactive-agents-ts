import * as React from "react";
import { createToastQueue, type IconRegistry, type Toast, type ToastButton, type ToastQueue, type ToastQueueOptions } from "@reactive-agents/ui-core";
import { RaButton } from "./RaButton.js";
import { RaIcon } from "./icons.js";

/** The toaster: a store of the toast stack plus `success`, `error`, `warning`, `info`, `connection`, `prompt`, `permanent`, `remove`, `removeByKey`. */
export type ToasterStore = ToastQueue;

/**
 * Create a toaster (ui-core `createToastQueue` with the platform's timers). Make one per app
 * (`export const toast = createToaster();`) or one per subtree with {@link ToasterProvider}.
 * `options` swap the timer and id source (tests).
 */
export function createToaster(options: ToastQueueOptions = {}): ToasterStore {
  return createToastQueue(options);
}

const ToasterContext = React.createContext<ToasterStore | undefined>(undefined);

/** Props of {@link ToasterProvider}. */
export interface ToasterProviderProps {
  readonly toaster: ToasterStore;
  readonly children?: React.ReactNode;
}

/** Make `toaster` the toaster of every `Toaster` and `useToaster` below it. */
export function ToasterProvider({ toaster, children }: ToasterProviderProps): React.ReactElement {
  return <ToasterContext.Provider value={toaster}>{children}</ToasterContext.Provider>;
}

/** The toaster in context, if one was set. */
export function useToaster(): ToasterStore | undefined {
  return React.useContext(ToasterContext);
}

const NO_SUBSCRIBE = (): (() => void) => () => {};
const NO_TOASTS: readonly Toast[] = [];
const getNoToasts = (): readonly Toast[] => NO_TOASTS;

/** The current toast stack of a toaster, re-rendering on every change (empty when `toaster` is undefined). */
export function useToasts(toaster: ToasterStore | undefined): readonly Toast[] {
  const subscribe = React.useMemo(() => (toaster ? (onChange: () => void): (() => void) => toaster.subscribe(() => onChange()) : NO_SUBSCRIBE), [toaster]);
  const get = toaster ? toaster.get : getNoToasts;
  return React.useSyncExternalStore(subscribe, get, get);
}

/** Props of {@link Toaster}. */
export interface ToasterProps {
  /** The toaster to render; defaults to the one in context. */
  readonly toaster?: ToasterStore | undefined;
  /** Distance from the viewport bottom, px (default 24). */
  readonly bottom?: number;
  /** Which bottom corner (default right). */
  readonly side?: "left" | "right";
  /** Accessible name of the dismiss button. */
  readonly dismissLabel?: string;
  /** Registry that wins over the one in context. */
  readonly icons?: IconRegistry | undefined;
  readonly className?: string;
  /** Replaces the kind icon of one toast. */
  readonly icon?: (toast: Toast) => React.ReactNode;
  /** Replaces the whole card of one toast; `dismiss` removes it. */
  readonly item?: (toast: Toast, ctx: { readonly dismiss: () => void }) => React.ReactNode;
}

const KIND_ICON: Record<Toast["kind"], string> = {
  success: "check-circle",
  error: "alert-circle",
  warning: "alert",
  info: "info",
  connection: "bolt",
};
const BUTTON_VARIANT = { primary: "primary", danger: "danger", ghost: "default" } as const;
const roleOf = (t: Toast): "alert" | "status" => (t.kind === "error" || t.kind === "warning" ? "alert" : "status");

/**
 * The toast stack: fixed to the bottom corner, newest last. Pass a `toaster` (from
 * `createToaster()`) or share one through `ToasterProvider`; with neither it renders nothing. Each
 * toast shows an icon for its kind, a title, an optional message and link, optional action
 * buttons, and a dismiss button. Errors and warnings are announced assertively (`role="alert"`),
 * the rest politely (`role="status"`). Toasts time out by their own `durationMs`.
 *
 * Customize: `--ra-*` variables (`--ra-surface-pop`, `--ra-shadow-pop`, `--ra-z-toast`, the
 * outcome colours); `className`; `bottom`; `side`; the `icon` render prop (per toast) or the `item`
 * render prop (replaces the whole card). Hooks: `data-ra-toaster`, `data-ra-toast`, `data-kind`.
 */
export function Toaster({ toaster: given, bottom = 24, side = "right", dismissLabel = "Dismiss", icons, className = "", icon, item }: ToasterProps): React.ReactElement {
  const inherited = useToaster();
  const toaster = given ?? inherited;
  const toasts = useToasts(toaster);
  const [busyId, setBusyId] = React.useState<string | null>(null);

  const runButton = async (t: Toast, b: ToastButton): Promise<void> => {
    setBusyId(t.id);
    try {
      await b.onClick();
      if (b.closeOnClick !== false) toaster?.remove(t.id);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className={`ra-toaster ${className}`.trim()} data-ra-toaster="" data-side={side} style={{ bottom: `${bottom}px` }} aria-live="polite">
      {toasts.map((t) =>
        item ? (
          <React.Fragment key={t.id}>{item(t, { dismiss: () => toaster?.remove(t.id) })}</React.Fragment>
        ) : (
          <div key={t.id} className="ra-toast" role={roleOf(t)} data-ra-toast="" data-kind={t.kind}>
            <span className="ra-toast-icon">{icon ? icon(t) : <RaIcon name={KIND_ICON[t.kind]} size={16} icons={icons} />}</span>
            <div className="ra-toast-body">
              <div className="ra-toast-title">{t.title}</div>
              {t.message ? <p className="ra-toast-message">{t.message}</p> : null}
              {t.action ? (
                <a className="ra-toast-link" href={t.action.href} onClick={() => toaster?.remove(t.id)}>
                  {t.action.label}
                </a>
              ) : null}
              {t.buttons && t.buttons.length > 0 ? (
                <div className="ra-toast-buttons">
                  {t.buttons.map((b) => (
                    <RaButton key={b.label} variant={BUTTON_VARIANT[b.variant ?? "ghost"]} disabled={busyId === t.id} onClick={() => void runButton(t, b)}>
                      {b.label}
                    </RaButton>
                  ))}
                </div>
              ) : null}
            </div>
            <button type="button" className="ra-toast-x" aria-label={dismissLabel} onClick={() => toaster?.remove(t.id)}>
              <RaIcon name="x" size={14} icons={icons} />
            </button>
          </div>
        ),
      )}
    </div>
  );
}
