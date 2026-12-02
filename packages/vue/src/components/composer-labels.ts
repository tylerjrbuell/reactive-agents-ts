/** Every visible string of the `Composer`, so a host can translate or reword it. Pass any subset as `labels`. */
export interface ComposerLabels {
  /** Accessible name of the textarea. */
  input: string;
  placeholder: string;
  /** Placeholder while a run is going. */
  placeholderRunning: string;
  /** Accessible name and tooltip of the send button. */
  send: string;
  queue: string;
  stop: string;
  /** Tooltip of the send button in its queue state. */
  queueTip: string;
  /** Visible text on the queue button. */
  queueShort: string;
  /** "Queued:" before the preview in the queued strip. */
  queuedPrefix: string;
  queuedWaiting: string;
  sendNow: string;
  /** Accessible name of the strip's clear button. */
  clearQueued: string;
  /** Visible text of the strip's clear button. */
  clear: string;
  /** After the `/` key hint. */
  commandsHint: string;
  enterSend: string;
  enterQueue: string;
  newLine: string;
  /** After the Esc key hint (while a message is queued). */
  clearHint: string;
  /** Accessible name of the slash menu. */
  menu: string;
}

/** English defaults for {@link ComposerLabels}. */
export const DEFAULT_COMPOSER_LABELS: ComposerLabels = {
  input: "Message",
  placeholder: "Message the agent",
  placeholderRunning: "Reply in progress. Type to queue your next message",
  send: "Send message",
  queue: "Queue message",
  stop: "Stop reply",
  queueTip: "Queue: sent when this reply finishes",
  queueShort: "Queue",
  queuedPrefix: "Queued:",
  queuedWaiting: "sends when this run ends",
  sendNow: "Send now",
  clearQueued: "Clear queued message",
  clear: "Clear",
  commandsHint: "commands",
  enterSend: "send",
  enterQueue: "queue",
  newLine: "new line",
  clearHint: "clear",
  menu: "Slash commands",
};
