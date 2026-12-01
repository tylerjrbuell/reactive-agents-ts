import { describe, expect, test } from "bun:test";
import { promptRows } from "./chat-prompt-rows.js";
import { CHAT_COMMANDS, parseSlash, resolveCommand } from "./chat-commands.js";
import { pickerItems, type PickerContext } from "./chat-menu-items.js";
import { isLiveConfigCommand } from "./chat-live-config.js";
import { EMPTY_CATALOG } from "./chat-quickbar-data.js";
import type { PromptType, StoredPrompt } from "./stores/prompt-store.js";

const p = (id: number, type: PromptType, name: string, body = `body ${id}`): StoredPrompt => ({ id, name, body, type, tags: "", attachments: { tools: [], mcpServerIds: [] }, createdAt: id, updatedAt: id });
const library = [p(1, "system", "Tone", "Be brief"), p(2, "task", "Weekly report", "Write the weekly report"), p(3, "snippet", "Greeting", "Hello there")];

describe("/prompt command registration", () => {
  test("/prompt and its alias /p are picker commands that need no turns", () => {
    for (const name of ["prompt", "p"]) {
      const cmd = resolveCommand(parseSlash(`/${name} `)!);
      expect(cmd).toMatchObject({ name, picker: "prompt", needsTurns: false });
    }
    expect(CHAT_COMMANDS.find((c) => c.name === "p")?.summary).toContain("/prompt");
  });

  test("it only fills the composer, so it is allowed during a run", () => {
    expect(isLiveConfigCommand("prompt")).toBe(true);
    expect(isLiveConfigCommand("p")).toBe(true);
  });
});

describe("promptRows", () => {
  const names = (q: string) => promptRows(library, q, () => undefined).map((r) => r.label);

  test("empty query lists every prompt, task and snippet first (the button's order)", () => {
    expect(names("")).toEqual(["Weekly report", "Greeting", "Tone"]);
  });

  test("filters by name or body through the picker's ranking", () => {
    expect(names("brief")).toEqual(["Tone"]);
    expect(names("WEEKLY")).toEqual(["Weekly report"]);
  });

  test("choosing a row hands that prompt to the shared pick path once", () => {
    const picked: number[] = [];
    const rows = promptRows(library, "greet", (x) => void picked.push(x.id));
    void rows[0]!.run();
    expect(picked).toEqual([3]);
  });

  test("`edit <query>` lists the matches as Edit rows; choosing one flags the edit intent, then picks that prompt", () => {
    const events: string[] = [];
    const rows = promptRows(library, "edit greet", (x) => void events.push(`pick:${x.id}`), () => void events.push("edit"));
    expect(rows.map((r) => r.label)).toEqual(["Edit Greeting"]);
    expect(rows[0]?.icon).toBe("edit");
    void rows[0]!.run();
    expect(events).toEqual(["edit", "pick:3"]);
  });

  test("a bare `edit` lists every prompt as an Edit row; a name that merely starts with edit is a normal search", () => {
    expect(promptRows(library, "edit", () => undefined, () => undefined)).toHaveLength(3);
    const lib = [p(9, "task", "Editorial", "x")];
    expect(promptRows(lib, "editorial", () => undefined, () => undefined)[0]?.label).toBe("Editorial");
  });

  test("an empty library shows the picker's empty-state text, and the row picks nothing", () => {
    const picked: number[] = [];
    const [row, ...more] = promptRows([], "", (x) => void picked.push(x.id));
    expect(more).toEqual([]);
    expect(row?.label).toBe("No saved prompts yet.");
    void row!.run();
    expect(picked).toEqual([]);
  });

  test("no match shows the no-match text", () => {
    expect(promptRows(library, "zzz", () => undefined)[0]?.label).toBe("No saved prompt matches. Clear the search or pick All.");
  });
});

describe("pickerItems for /prompt", () => {
  const ctx = (input: string, extra: Partial<PickerContext> = {}): PickerContext => {
    const slash = parseSlash(input)!;
    return {
      slash,
      command: resolveCommand(slash),
      cfg: {},
      provider: "ollama",
      model: "m",
      models: [],
      providers: [],
      thinkingChoice: "auto",
      modelThinking: null,
      strategy: "reactive",
      workspace: "",
      shell: "off",
      toolNames: [],
      catalog: EMPTY_CATALOG,
      skills: null,
      pinned: [],
      docs: [],
      apply: () => undefined,
      setProvider: () => undefined,
      toggle: () => undefined,
      swapDraft: () => undefined,
      browseWorkspace: () => undefined,
      info: () => undefined,
      ...extra,
    };
  };

  test("/prompt <text> and /p <text> list the matching saved prompts", () => {
    for (const input of ["/prompt report", "/p report"]) {
      expect(pickerItems(ctx(input, { prompts: library, pickPrompt: () => undefined })).map((r) => r.label)).toEqual(["Weekly report"]);
    }
  });

  test("a row runs the shared pick with the stored prompt", () => {
    const picked: StoredPrompt[] = [];
    const rows = pickerItems(ctx("/prompt tone", { prompts: library, pickPrompt: (x) => void picked.push(x) }));
    void rows[0]!.run();
    expect(picked).toEqual([library[0]!]);
  });

  test("before the library loads it reads as empty", () => {
    expect(pickerItems(ctx("/prompt "))[0]?.label).toBe("No saved prompts yet.");
  });
});
