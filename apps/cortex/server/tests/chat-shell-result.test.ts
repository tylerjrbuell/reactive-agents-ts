// A shell command that fails in a chat, from the real shell to the drawn tool card. Only the model is
// scripted: the shell runs, the kernel renders its result as text (core `renderShellResult`), the chat
// server streams and stores that text, and the UI reads it back (ui-core `parseShellResultText`).
//
// The UI tests once fed the card a `{ stdout, stderr }` object the server never sends, so they passed
// while chat never showed a stderr section (QA round 5). This test has no hand-built result.
//
// Two ways a command runs in a chat, because each has its own stream: `sh -c` always waits for the
// user's approval and its result comes from the continued run (`chat-resume-stream.ts`); a plain
// command runs inside the turn's own stream (`chatStream`).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { foldTurnTrace, initialTurnTrace, type TraceToolCall, type UiStreamEvent } from "@reactive-agents/ui-core";
import { chatRouter } from "../api/chat.js";
import { applySchema } from "../db/schema.js";
import type { ChatStreamEvent } from "../services/chat-detached-turn.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { renderComponent } from "../../ui/src/lib/components/kit/test-render.js";
import { parseShellResult } from "../../ui/src/lib/shell-exit-display.js";

const TIMELINE = join(import.meta.dir, "../../ui/src/lib/components/ChatTurnTimeline.svelte");

let root: string;
let db: Database;
let svc: ChatSessionService;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-shell-result-"));
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db);
});
afterAll(async () => {
  await svc.disposeAll();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

interface ShellCalls {
  /** The call as the open page folds it from the turn's events. */
  readonly live: TraceToolCall;
  /** The call as a reload reads it from the session route. */
  readonly stored: TraceToolCall;
  /** Whether the command waited for the user's approval. */
  readonly approved: boolean;
}

/** One chat turn whose scripted model runs `command` in the real shell. A held command is approved. */
async function runInChat(command: string): Promise<ShellCalls> {
  const dir = mkdtempSync(join(root, "chat-"));
  const id = await svc.createSession({
    agentConfig: {
      provider: "test",
      strategy: "reactive",
      maxIterations: 4,
      tools: ["shell-execute"],
      terminalShellAdditionalCommands: "sh, exit",
      workspace: dir,
      durableRuns: { enabled: true, dir: join(dir, "durable") },
      ...(command.startsWith("sh ") ? {} : { askBeforeRiskyTools: false }),
      testScenario: [{ toolCall: { name: "shell-execute", args: { command } } }, { text: "The command failed with exit code 2." }],
    },
  });

  let trace = initialTurnTrace();
  let heldRunId: string | undefined;
  const follow = async (events: AsyncIterable<ChatStreamEvent>): Promise<void> => {
    for await (const ev of events) {
      if (ev._tag === "StreamCompleted") heldRunId = ev.pendingApproval?.runId;
      // The page gets the events as JSON.
      trace = foldTurnTrace(trace, JSON.parse(JSON.stringify(ev)) as UiStreamEvent);
    }
  };
  await follow(svc.chatStream(id, "run it"));
  const approved = heldRunId !== undefined;
  if (heldRunId !== undefined) {
    const started = await svc.approvals.startResolve(id, heldRunId, "approved");
    if (!started.ok) throw new Error(started.message);
    trace = initialTurnTrace();
    await follow(started.events);
  }

  const res = await new Elysia().use(chatRouter(svc)).handle(new Request(`http://localhost/api/chat/sessions/${id}`));
  const session = (await res.json()) as { readonly turns: readonly { readonly role: string; readonly trace?: { readonly toolCalls?: readonly TraceToolCall[] } }[] };
  return { live: onlyShellCall(trace.calls), stored: onlyShellCall(session.turns.find((t) => t.role === "assistant")?.trace?.toolCalls), approved };
}

function onlyShellCall(calls: readonly TraceToolCall[] | undefined): TraceToolCall {
  const found = (calls ?? []).filter((c) => c.name === "shell-execute");
  expect(found).toHaveLength(1);
  expect(found[0]!.status).toBe("failed");
  return found[0]!;
}

/** The open tool card of `call`: its collapsible stderr section, and everything else. */
async function cardOf(call: TraceToolCall): Promise<{ readonly stderr: string; readonly rest: string }> {
  const { args: _args, ...shown } = call; // the command itself names the words the assertions look for
  const html = await renderComponent(TIMELINE, {
    turn: { id: 1, role: "assistant", content: "done", tokensUsed: 0, ts: 1, toolCalls: [shown] },
    initialOpen: [`i${call.iteration}`, call.id],
  });
  const stderr = /<details[^>]*data-testid="shell-stderr"[^]*?<\/details>/.exec(html)?.[0] ?? "";
  return { stderr, rest: html.replace(stderr, "") };
}

const SHORT = "echo OUT_LINE; echo ERR_LINE >&2; exit 2";
/**
 * About 14,000 characters on each stream, more than the kernel's result budget, the stream cap and the
 * stored cap. The kernel cuts first, to its budget, so the later two do not cut again here; their own
 * cut is tested in ui-core (`shell-result.test.ts`) and `chat-resume-stream.test.ts`.
 */
const LONG = "seq -f OUT_%g 1 1700; seq -f ERR_%g 1 1700 >&2; exit 2";

describe.each([
  ["approved by the user", (script: string) => `sh -c '${script}'`, true],
  ["run without asking", (script: string) => script, false],
] as const)("a failed shell command in a chat turn, %s", (_name, commandOf, approved) => {
  it("streams and stores exit code, stdout and stderr apart, and the card draws them apart", async () => {
    const calls = await runInChat(commandOf(SHORT));
    expect(calls.approved).toBe(approved);
    for (const call of [calls.live, calls.stored]) {
      const shell = parseShellResult(call.name, call.error ?? call.result);
      expect(shell?.exitCode).toBe(2);
      // The kernel folds runs of blank lines, which takes the newline that ends each stream.
      expect(shell?.stdout.trimEnd()).toBe("OUT_LINE");
      expect(shell?.stderr.trimEnd()).toBe("ERR_LINE");
      const card = await cardOf(call);
      expect(card.rest).toContain('data-testid="shell-exit-badge"');
      expect(card.rest).toContain("exit 2");
      expect(card.rest).toContain("OUT_LINE");
      expect(card.rest).not.toContain("ERR_LINE");
      expect(card.stderr).toContain("ERR_LINE");
      expect(card.stderr).not.toContain("OUT_LINE");
    }
  }, 30_000);

  it("keeps stderr and the exit code of an output far over the kernel's budget", async () => {
    const calls = await runInChat(commandOf(LONG));
    for (const call of [calls.live, calls.stored]) {
      const text = call.error ?? call.result;
      expect(text!.length).toBeLessThan(14_000);
      const shell = parseShellResult(call.name, text);
      expect(shell?.exitCode).toBe(2);
      expect(shell?.stdout).toStartWith("OUT_1\n");
      expect(shell?.stdout).not.toContain("ERR_");
      // The first error and the last one, which a cut at the end would lose.
      expect(shell?.stderr).toStartWith("ERR_1\n");
      expect(shell?.stderr).toEndWith("ERR_1700\n");
      expect(shell?.stderr).not.toContain("OUT_");
      const card = await cardOf(call);
      expect(card.rest).toContain("exit 2");
      expect(card.stderr).toContain("ERR_1700");
    }
  }, 30_000);
});
