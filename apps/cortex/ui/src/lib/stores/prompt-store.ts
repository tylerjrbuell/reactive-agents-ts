import { writable } from "svelte/store";
import { CORTEX_SERVER_URL } from "$lib/constants.js";
import { normalizeAttachments, type PromptAttachments } from "$lib/prompt-attachments.js";
import { normalizeSnapshot, type PromptSnapshot } from "$lib/prompt-snapshot.js";

export const PROMPT_TYPES = ["system", "persona", "task", "snippet"] as const;

/** Sentence-case label of each prompt type. */
export const PROMPT_TYPE_LABEL = { system: "System", persona: "Persona", task: "Task", snippet: "Snippet" } as const satisfies Record<(typeof PROMPT_TYPES)[number], string>;

/** Kit Badge tone per type: system and persona prompts shape the agent (violet), tasks are its work (cyan), snippets neutral. */
export const PROMPT_TYPE_TONE = { system: "accent", persona: "accent", task: "io", snippet: "neutral" } as const satisfies Record<(typeof PROMPT_TYPES)[number], "accent" | "io" | "neutral">;
export type PromptType = (typeof PROMPT_TYPES)[number];

export interface StoredPrompt {
  id: number;
  name: string;
  body: string;
  type: PromptType;
  tags: string;
  /** Tools and MCP servers picking this prompt prefills (`lib/prompt-attachments.ts`). */
  attachments: PromptAttachments;
  /** Chat config (and how to run it) saved with the prompt (`lib/prompt-snapshot.ts`); null or absent for a plain prompt. */
  snapshot?: PromptSnapshot | null;
  /** Times the prompt was picked; absent from an older server (read as 0). */
  useCount?: number;
  /** Epoch ms of the latest pick; null or absent when never used. */
  lastUsedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PromptSaveInput {
  name: string;
  body: string;
  type?: PromptType;
  tags?: string[];
  /** Omitted on update = keep what is stored. */
  attachments?: PromptAttachments;
  /** Omitted on update = keep what is stored; `null` clears it. The server sweeps secrets before storing. */
  snapshot?: PromptSnapshot | null;
}
const store = writable<StoredPrompt[]>([]);

export const promptStore = {
  subscribe: store.subscribe,

  async load() {
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/prompts`);
      if (res.ok) {
        const data: unknown = await res.json();
        if (Array.isArray(data)) {
          store.set((data as Array<Omit<StoredPrompt, "attachments" | "snapshot"> & { attachments?: unknown; snapshot?: unknown }>).map((p) => ({ ...p, attachments: normalizeAttachments(p.attachments), snapshot: normalizeSnapshot(p.snapshot) })));
        }
      }
    } catch {
      // ignore — server may not be reachable
    }
  },

  async save(input: PromptSaveInput): Promise<boolean> {
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: input.name,
          body: input.body,
          type: input.type ?? "snippet",
          tags: input.tags ?? [],
          ...(input.attachments ? { attachments: input.attachments } : {}),
          ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
        }),
      });
      if (res.ok) await promptStore.load();
      return res.ok;
    } catch {
      return false;
    }
  },

  async update(id: number, input: PromptSaveInput): Promise<boolean> {
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/prompts/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: input.name,
          body: input.body,
          type: input.type ?? "snippet",
          tags: input.tags ?? [],
          ...(input.attachments ? { attachments: input.attachments } : {}),
          ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
        }),
      });
      if (res.ok) await promptStore.load();
      return res.ok;
    } catch {
      return false;
    }
  },

  /** Count one pick: the local row updates at once, the server call is best-effort (a failure never blocks a pick). */
  async recordUse(id: number): Promise<void> {
    const now = Date.now();
    store.update((list) => list.map((p) => (p.id === id ? { ...p, useCount: (p.useCount ?? 0) + 1, lastUsedAt: now } : p)));
    try {
      await fetch(`${CORTEX_SERVER_URL}/api/prompts/${id}/use`, { method: "POST" });
    } catch {
      // ignore: the next load shows the server's count
    }
  },

  async delete(id: number): Promise<void> {
    try {
      await fetch(`${CORTEX_SERVER_URL}/api/prompts/${id}`, { method: "DELETE" });
    } catch {
      // ignore
    }
    store.update((list) => list.filter((p) => p.id !== id));
  },
};
