/**
 * Typed dispatcher for slash commands executed from `ChatPanel.svelte`.
 * Keeps the command routing logic pure and unit-testable without coupling
 * directly to Svelte stores or DOM APIs.
 */
import { commandWantsArg } from "@reactive-agents/ui-core";
import { parseExportFormat, parseKeepLast, type ChatCommand } from "./chat-commands.js";
import type { ExportFormat } from "./chat-export.js";
import { inlineActivations, parseInlineCommands, promptWithoutCommands } from "./chat-inline-commands.js";
import { modeHint } from "./chat-mode.js";
import { parsePlanArg } from "./plan-command.js";
import { agentControlEnabled, toggleAgentControlPatch } from "./proposal-view.js";

/** Side-effect callbacks injected by the chat host. */
export interface ChatSlashRunnerContext {
  readonly turnCount: number;
  readonly todoCount: number;
  readonly cfg: Record<string, unknown>;
  readonly skillNames: readonly string[];
  readonly clearChat: () => Promise<void>;
  readonly compactChat: (keepLast?: number) => Promise<void>;
  readonly forkFrom: () => Promise<void>;
  readonly rerunLast: () => Promise<void>;
  readonly copyAllConversation: () => Promise<void>;
  readonly exportConversation: (format: ExportFormat) => Promise<void>;
  readonly openHelp: () => void;
  readonly completeCommand: (cmd: ChatCommand) => void;
  readonly clearMessage: () => void;
  readonly askBtw: (question: string) => Promise<void>;
  readonly runGoal: (name: "goal" | "loop" | "schedule", arg: string) => Promise<void>;
  readonly applyConfig: (what: string, patch: Record<string, unknown>) => Promise<void>;
  readonly setPlanHidden: (hidden: boolean) => void;
  readonly setChatMode: (mode: "plan" | "execute") => Promise<void>;
  readonly pinSessionSkills: (names: readonly string[]) => Promise<void>;
  readonly sendPrompt: (prompt: string, turnSkills: readonly string[]) => Promise<void>;
  readonly renameSession: (name: string) => Promise<void>;
  readonly rewindLastUser: () => Promise<void>;
  readonly toast: {
    readonly info: (title: string, detail?: string) => void;
    readonly error: (title: string, detail?: string) => void;
  };
}

/**
 * Execute a resolved slash command against `ctx`.
 * Returns early when a command requires turns or an argument that is missing.
 */
export async function executeChatSlashCommand(
  cmd: ChatCommand,
  arg: string,
  ctx: ChatSlashRunnerContext,
): Promise<void> {
  if (cmd.needsTurns && ctx.turnCount === 0) {
    ctx.toast.error(`Nothing to ${cmd.name} yet`);
    return;
  }
  if (commandWantsArg(cmd) && arg === "") {
    ctx.completeCommand(cmd);
    return;
  }
  ctx.clearMessage();
  switch (cmd.name) {
    case "clear":
      return void (await ctx.clearChat());
    case "compact":
      return void (await ctx.compactChat(parseKeepLast(arg)));
    case "fork":
      return void (await ctx.forkFrom());
    case "rerun":
      return void (await ctx.rerunLast());
    case "copy":
      return void (await ctx.copyAllConversation());
    case "export": {
      const format = parseExportFormat(arg);
      if (!format) return void ctx.toast.error("Unknown format", "Use /export md, json or jsonl");
      return void (await ctx.exportConversation(format));
    }
    case "help":
      ctx.openHelp();
      return;
    case "model":
    case "provider":
    case "skill":
    case "skills":
    case "thinking":
    case "docs":
    case "strategy":
    case "tools":
    case "terminal":
    case "workspace":
    case "directories":
    case "iterations":
    case "approvals":
    case "durable":
    case "prompt":
    case "p":
    case "mcp":
      return;
    case "btw":
      return void (await ctx.askBtw(arg.trim()));
    case "goal":
    case "loop":
    case "schedule":
      return void (await ctx.runGoal(cmd.name, arg));
    case "agent": {
      const want = arg.toLowerCase() === "on" ? true : arg.toLowerCase() === "off" ? false : !agentControlEnabled(ctx.cfg);
      if (want === agentControlEnabled(ctx.cfg)) return void ctx.toast.info(`Agent control already ${want ? "on" : "off"}`);
      return void (await ctx.applyConfig(
        want ? "Agent may propose changes (you approve each)" : "Agent control off",
        want ? toggleAgentControlPatch(ctx.cfg) : { agentControl: false },
      ));
    }
    case "plan": {
      const plan = parsePlanArg(arg);
      ctx.setPlanHidden(plan.kind === "hide");
      if (plan.kind === "hide") return void ctx.toast.info("To-do hidden", "/plan show brings it back");
      if (plan.kind === "show") return void ctx.toast.info(ctx.todoCount > 0 ? "To-do shown" : "No to-do list yet");
      await ctx.setChatMode("plan");
      if (plan.kind === "mode") return void ctx.toast.info("Plan mode", modeHint("plan"));
      ctx.clearMessage();
      const segs = parseInlineCommands(plan.task, ctx.skillNames);
      const acts = inlineActivations(segs);
      const task = promptWithoutCommands(segs) || plan.task;
      await ctx.pinSessionSkills(acts.session);
      return void (await ctx.sendPrompt(task, acts.turn));
    }
    case "execute":
    case "go":
      await ctx.setChatMode("execute");
      if (arg.trim() === "") return void ctx.toast.info("Execute mode", modeHint("execute"));
      ctx.clearMessage();
      return void (await ctx.sendPrompt(arg.trim(), []));
    case "rename":
      return void (await ctx.renameSession(arg));
    case "rewind":
      return void (await ctx.rewindLastUser());
  }
}
