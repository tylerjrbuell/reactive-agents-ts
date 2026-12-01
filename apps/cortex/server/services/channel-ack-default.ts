/**
 * The hub's default turn acknowledgement for a new route.
 *
 * A Telegram route the owner did not give an `ack` gets `{ source: "narration" }`: a typing indicator,
 * then the agent's own first line before it uses tools, forwarded as the ack (no extra model call), and
 * one canned "Still working on it…" after 20s if nothing was sent. An explicit `ack` (including `false`,
 * the owner's "off", and `source: "model"`) is never touched, and a webhook route never gets one (the
 * framework refuses the key there). Pure.
 */
import type { RouteSpecInput } from "@reactive-agents/channels";

/** The ack a new Telegram route starts with. */
export const DEFAULT_TELEGRAM_ACK = { source: "narration" } as const;

/** `spec` with the platform's default ack added when the owner set none; otherwise `spec` unchanged. */
export const withDefaultAck = (spec: RouteSpecInput, platform: string | undefined): RouteSpecInput =>
  platform === "telegram" && spec.ack === undefined ? { ...spec, ack: { ...DEFAULT_TELEGRAM_ACK } } : spec;
