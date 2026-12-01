/**
 * A request, from the chat `/prompt` command, for the composer's prompt button to pick a saved
 * prompt. The button owns the `{{name}}` fill dialog and the composer's insert, so the command
 * hands the prompt over instead of repeating that path (`lib/prompt-pick.ts`).
 */
import { get, writable } from "svelte/store";
import type { StoredPrompt } from "./prompt-store.js";

/** The prompt to pick; null = nothing requested. */
export const promptPickRequest = writable<StoredPrompt | null>(null);

/** Ask the composer's prompt button to pick `prompt`. */
export const requestPromptPick = (prompt: StoredPrompt): void => promptPickRequest.set(prompt);

let editIntent = false;

/**
 * Mark the next request as "edit it first" (`/prompt edit …`): the button opens the prompt in its
 * inline editor instead of picking. Set just before `requestPromptPick`; read once by `takePromptEditIntent`.
 */
export const flagPromptEdit = (): void => {
  editIntent = true;
};

/** Read and clear the edit intent. */
export function takePromptEditIntent(): boolean {
  const v = editIntent;
  editIntent = false;
  return v;
}

/** Read and clear the request. */
export function takePromptPickRequest(): StoredPrompt | null {
  const v = get(promptPickRequest);
  promptPickRequest.set(null);
  return v;
}
