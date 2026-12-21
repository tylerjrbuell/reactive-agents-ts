/**
 * Coordinates the single unified right-side Inspector drawer across routes so
 * `WorkbenchShell` never opens a competing drawer when `ChatTraceDrawerHost`
 * is mounted (e.g. inside `/chat` or `/autonomics` Bot Home Chat).
 */
import { writable } from "svelte/store";
import type { BotAutonomousRunCard } from "$lib/bot-home-chat.js";

/** Count of mounted `ChatTraceDrawerHost` instances (> 0 hides shell's duplicate right drawer). */
export const unifiedChatInspectorCount = writable<number>(0);

/** Currently focused autonomous run card inside the unified Inspector (optional). */
export const inspectedAutonomousRun = writable<BotAutonomousRunCard | null>(null);
