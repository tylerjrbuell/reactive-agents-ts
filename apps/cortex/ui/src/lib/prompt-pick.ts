/**
 * The one pick path for a saved prompt: the prompt button (`PromptPickerButton`) and the chat
 * `/prompt` command both end here, so the `{{name}}` fill dialog and the caller's `onSelect`
 * (insert the text, offer the prompt's tools) run the same way, once, whichever way it was picked.
 */
import { resolvePickedPrompt, type ValueStorage } from "./prompt-variables.js";
import type { StoredPrompt } from "./stores/prompt-store.js";

/** An unsaved edit of the picked prompt (inline "Use once"): the text to use instead of the saved body. */
export interface PromptOverride {
  readonly body: string;
  readonly name?: string;
}

/** Seams of the pick: the fill dialog and what to do with the chosen text. */
export interface PickPromptDeps {
  /** Use this edited text instead of the saved body (same fill, same onSelect, no usage bump while it differs). */
  readonly override?: PromptOverride;
  /** Ask for each `{{name}}` in the body before `onSelect` runs (cancel selects nothing). */
  readonly fillVariables: boolean;
  /** Ask the user for each name (defaults pre-filled); resolve to values, or null on cancel. */
  readonly ask: (names: string[], defaults: Record<string, string>, fromGlobal?: string[]) => Promise<Record<string, string> | null>;
  /** Names the server already has a value for (a global or built-in): filled, not asked. */
  readonly known?: (names: string[]) => Promise<Record<string, string>>;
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
  const { override } = deps;
  // An edited pick (inline "Use once") selects the edited text; the saved prompt's tools and run hints still apply.
  const picked: StoredPrompt = override ? { ...prompt, body: override.body, name: override.name ?? prompt.name } : prompt;
  const body = picked.body;
  // Only an unsaved edit skips the count: usage belongs to the saved prompt, as saved.
  const counts = override === undefined || override.body === prompt.body;
  const text = deps.fillVariables
    ? await resolvePickedPrompt(body, { ask: deps.ask, ...(deps.known ? { known: deps.known } : {}), ...(deps.storage ? { storage: deps.storage } : {}) })
    : body;
  if (text === null) return false;
  deps.onSelect(text, picked);
  if (counts) countUse(prompt, deps);
  return true;
}
