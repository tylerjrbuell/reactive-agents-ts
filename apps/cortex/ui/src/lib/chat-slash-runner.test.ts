import { describe, expect, test } from "bun:test";
import { CHAT_REGISTRY } from "./chat-commands.js";
import { executeChatSlashCommand, type ChatSlashRunnerContext } from "./chat-slash-runner.js";

const findCommand = (name: string) => CHAT_REGISTRY.find(name);

function makeCtx(overrides: Partial<ChatSlashRunnerContext> = {}) {
  const calls: string[] = [];
  const ctx: ChatSlashRunnerContext = {
    turnCount: 2,
    todoCount: 1,
    cfg: {},
    skillNames: ["review"],
    clearChat: async () => void calls.push("clear"),
    compactChat: async (keepLast) => void calls.push(`compact:${keepLast ?? "auto"}`),
    forkFrom: async () => void calls.push("fork"),
    rerunLast: async () => void calls.push("rerun"),
    copyAllConversation: async () => void calls.push("copy"),
    exportConversation: async (format) => void calls.push(`export:${format}`),
    openHelp: () => void calls.push("help"),
    completeCommand: (cmd) => void calls.push(`complete:${cmd.name}`),
    clearMessage: () => void calls.push("clearMessage"),
    askBtw: async (q) => void calls.push(`btw:${q}`),
    runGoal: async (name, arg) => void calls.push(`goal:${name}:${arg}`),
    applyConfig: async (what, patch) => void calls.push(`config:${what}:${JSON.stringify(patch)}`),
    setPlanHidden: (hidden) => void calls.push(`planHidden:${hidden}`),
    setChatMode: async (mode) => void calls.push(`mode:${mode}`),
    pinSessionSkills: async (names) => void calls.push(`pin:${names.join(",")}`),
    sendPrompt: async (prompt, turnSkills) => void calls.push(`send:${prompt}:${turnSkills.join(",")}`),
    renameSession: async (name) => void calls.push(`rename:${name}`),
    rewindLastUser: async () => void calls.push("rewind"),
    toast: {
      info: (t) => void calls.push(`toast.info:${t}`),
      error: (t) => void calls.push(`toast.error:${t}`),
    },
    ...overrides,
  };
  return { ctx, calls };
}

describe("executeChatSlashCommand", () => {
  test("blocks commands requiring turns when chat is empty", async () => {
    const { ctx, calls } = makeCtx({ turnCount: 0 });
    await executeChatSlashCommand(findCommand("compact")!, "", ctx);
    expect(calls).toEqual(["toast.error:Nothing to compact yet"]);
  });

  test("completes commands that want an argument when empty", async () => {
    const { ctx, calls } = makeCtx();
    await executeChatSlashCommand(findCommand("rename")!, "", ctx);
    expect(calls).toEqual(["complete:rename"]);
  });

  test("dispatches /export format validation and valid exports", async () => {
    const bad = makeCtx();
    await executeChatSlashCommand(findCommand("export")!, "yaml", bad.ctx);
    expect(bad.calls).toContain("toast.error:Unknown format");

    const good = makeCtx();
    await executeChatSlashCommand(findCommand("export")!, "json", good.ctx);
    expect(good.calls).toEqual(["clearMessage", "export:json"]);
  });

  test("dispatches /plan hide, /plan mode, and /plan with inline skill task", async () => {
    const hide = makeCtx();
    await executeChatSlashCommand(findCommand("plan")!, "hide", hide.ctx);
    expect(hide.calls).toEqual(["clearMessage", "planHidden:true", "toast.info:To-do hidden"]);

    const mode = makeCtx();
    await executeChatSlashCommand(findCommand("plan")!, "", mode.ctx);
    expect(mode.calls).toEqual(["clearMessage", "planHidden:false", "mode:plan", "toast.info:Plan mode"]);

    const task = makeCtx();
    await executeChatSlashCommand(findCommand("plan")!, "audit auth /review", task.ctx);
    expect(task.calls).toEqual([
      "clearMessage",
      "planHidden:false",
      "mode:plan",
      "clearMessage",
      "pin:",
      "send:audit auth:review",
    ]);
  });

  test("dispatches /agent toggle and reports no-op when already set", async () => {
    const noop = makeCtx({ cfg: { agentControl: true } });
    await executeChatSlashCommand(findCommand("agent")!, "on", noop.ctx);
    expect(noop.calls).toEqual(["clearMessage", "toast.info:Agent control already on"]);

    const off = makeCtx({ cfg: { agentControl: true } });
    await executeChatSlashCommand(findCommand("agent")!, "off", off.ctx);
    expect(off.calls).toEqual(["clearMessage", 'config:Agent control off:{"agentControl":false}']);
  });

  test("dispatches /compact keepLast and /execute prompt", async () => {
    const compact = makeCtx();
    await executeChatSlashCommand(findCommand("compact")!, "4", compact.ctx);
    expect(compact.calls).toEqual(["clearMessage", "compact:4"]);

    const exec = makeCtx();
    await executeChatSlashCommand(findCommand("execute")!, "ship it", exec.ctx);
    expect(exec.calls).toEqual(["clearMessage", "mode:execute", "clearMessage", "send:ship it:"]);
  });
});
