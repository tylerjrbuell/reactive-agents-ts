/**
 * The one pick path for a saved prompt: the prompt button (`PromptPickerButton`) and the chat
 * `/prompt` command both end here, so the `{{name}}` fill dialog and the caller's `onSelect`
 * (insert the text, offer the prompt's tools) run the same way, once, whichever way it was picked.
 */
import { resolvePickedPrompt, type ValueStorage } from "./prompt-variables.js";
import type { StoredPrompt } from "./stores/prompt-store.js";

/** Seams of the pick: the fill dialog and what to do with the chosen text. */
export interface PickPromptDeps {
  /** Ask for each `{{name}}` in the body before `onSelect` runs (cancel selects nothing). */
  readonly fillVariables: boolean;
  /** Ask the user for each name (defaults pre-filled); resolve to values, or null on cancel. */
  readonly ask: (names: string[], defaults: Record<string, string>) => Promise<Record<string, string> | null>;
  readonly storage?: ValueStorage;
  /** Called once with the text to use and the prompt itself (its attached tools). */
  readonly onSelect: (text: string, prompt: StoredPrompt) => void;
  /** Count the pick (`promptStore.recordUse`); called once after `onSelect`, never on a cancelled fill. A throw never blocks the pick. */
  readonly recordUse?: (id: number) => void | Promise<void>;
}

/** Fire-and-forget: a failed recording must not fail or delay the pick. */
function countUse(prompt: StoredPrompt, deps: PickPromptDeps): void {
  try {
    void Promise.resolve(deps.recordUse?.(prompt.id)).catch(() => undefined);
  } catch {
    // recording is best-effort
  }
}

/** Pick `prompt`: fill its placeholders when asked to, then `onSelect`. False when the user cancelled the fill. */
export async function pickPrompt(prompt: StoredPrompt, deps: PickPromptDeps): Promise<boolean> {
  if (!deps.fillVariables) {
    deps.onSelect(prompt.body, prompt);
    countUse(prompt, deps);
    return true;
  }
  const text = await resolvePickedPrompt(prompt.body, { ask: deps.ask, ...(deps.storage ? { storage: deps.storage } : {}) });
  if (text === null) return false;
  deps.onSelect(text, prompt);
  countUse(prompt, deps);
  return true;
}
