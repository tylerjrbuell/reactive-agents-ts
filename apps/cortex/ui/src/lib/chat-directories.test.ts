import { describe, expect, it } from "bun:test";
import { chatDirectories, directoriesChip, directoriesPatch, directoriesSaveable } from "./chat-directories.js";
import { quickBarChips, type QuickBarChipContext } from "./chat-quickbar-chips.js";
import { CHAT_COMMANDS } from "./chat-commands.js";
import { isLiveConfigCommand } from "./chat-live-config.js";

describe("chatDirectories", () => {
  it("reads the session's roots and summarises them", () => {
    const d = chatDirectories({ additionalRoots: [{ path: "~/docs" }, { path: "/data", access: "read-write" }] });
    expect(d.roots).toHaveLength(2);
    expect(d.summary).toBe("2 extra directories (1 writable)");
    expect(d.boundTo).toBeUndefined();
  });

  it("a chat bound to a saved agent names it, so the list is read only", () => {
    const d = chatDirectories({ additionalRoots: [{ path: "/data" }], boundAgent: { agentId: "a1", name: "Telegram" } });
    expect(d.boundTo).toBe("Telegram");
  });

  it("no roots reads as none", () => {
    expect(chatDirectories({}).summary).toBe("No extra directories");
  });
});

describe("directoriesPatch", () => {
  it("trims and dedupes like the Lab and keeps access as chosen", () => {
    expect(directoriesPatch([{ path: " /data ", access: "read-write" }, { path: "/data" }, { path: "~/x" }])).toEqual({
      additionalRoots: [{ path: "/data", access: "read-write" }, { path: "~/x" }],
    });
  });

  it("an empty list is [] so the server clears the old one", () => {
    expect(directoriesPatch([])).toEqual({ additionalRoots: [] });
    expect(directoriesPatch([{ path: "  " }])).toEqual({ additionalRoots: [] });
  });
});

describe("directoriesSaveable", () => {
  it("refuses what the Lab refuses: relative paths, ~user, empty and repeated entries", () => {
    expect(directoriesSaveable([{ path: "/abs" }, { path: "~/ok" }, { path: "~" }])).toBe(true);
    expect(directoriesSaveable([{ path: "relative/dir" }])).toBe(false);
    expect(directoriesSaveable([{ path: "~bob/x" }])).toBe(false);
    expect(directoriesSaveable([{ path: "" }])).toBe(false);
    expect(directoriesSaveable([{ path: "/a" }, { path: "/a" }])).toBe(false);
  });
});

describe("the /directories command and chip", () => {
  const ctx = { provider: "test", model: "m", strategyLabel: "reactive", thinkingChoice: "auto", pinnedSkillCount: 0, documentCount: 0 } as unknown as QuickBarChipContext;

  it("is a config command that works during a run and opens the directories picker", () => {
    const c = CHAT_COMMANDS.find((x) => x.name === "directories");
    expect(c?.picker).toBe("directories");
    expect(isLiveConfigCommand("directories")).toBe(true);
  });

  it("shows a chip only once a directory is granted", () => {
    expect(directoriesChip({})).toBeUndefined();
    expect(quickBarChips({}, ctx).some((c) => c.cmd === "/directories ")).toBe(false);
    const chip = quickBarChips({ additionalRoots: [{ path: "/data", access: "read-write" }] }, ctx).find((c) => c.cmd === "/directories ");
    expect(chip).toMatchObject({ text: "1 directory (1 writable)", on: true });
  });
});
