/**
 * Rows of the chat `/prompt` (alias `/p`) panel: the saved prompts, ranked and filtered by the
 * same rules as the prompt button's popover (`prompt-picker.ts`). Choosing a row hands the
 * prompt to the shared pick path (`prompt-pick.ts`), so nothing is repeated here. Pure.
 */
import type { MenuItem } from "./chat-menu.js";
import { emptyPromptsText, pickerPrompts } from "./prompt-picker.js";
import { PROMPT_TYPE_LABEL, type PromptType, type StoredPrompt } from "./stores/prompt-store.js";

/** The composer's button puts these first; every other type stays listed. */
const PREFERRED: readonly PromptType[] = ["task", "snippet"];

const firstLine = (body: string): string => {
  const line = body.split("\n").find((l) => l.trim() !== "") ?? "";
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
};

/** Menu rows for the prompts matching `query`; one explanatory row when there are none. */
export function promptRows(prompts: readonly StoredPrompt[], query: string, pick: (prompt: StoredPrompt) => void): MenuItem[] {
  const shown = pickerPrompts(prompts, { preferred: PREFERRED, search: query });
  const empty = emptyPromptsText(prompts.length, shown.length);
  if (empty !== null) return [{ key: "none", icon: "info", label: empty, run: () => undefined }];
  return shown.map((p): MenuItem => ({
    key: `prompt:${p.id}`,
    icon: "book",
    label: p.name || "Untitled",
    hint: PROMPT_TYPE_LABEL[p.type],
    detail: firstLine(p.body),
    run: () => pick(p),
  }));
}
