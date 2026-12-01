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

/** Read and clear the request. */
export function takePromptPickRequest(): StoredPrompt | null {
  const v = get(promptPickRequest);
  promptPickRequest.set(null);
  return v;
}
