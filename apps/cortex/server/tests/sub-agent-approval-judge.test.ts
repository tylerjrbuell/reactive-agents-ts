// A chat with the `answer-for-me` tool posture asks a judge about the calls it does not allow by
// itself. That holds for a sub-agent's call too: the judge settles it, or it goes to a person as the
// sub-agent's request. The turn is real (ChatSessionService, durable runs, scripted model); only the
// judge's backend is a local HTTP stub. The chat's config sets no judge options on its approval
// policy, as a person's config does: the posture alone brings the judge.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "../db/schema.js";
import type { ChatStreamEvent } from "../services/chat-detached-turn.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { durableApprovals } from "../services/durable-approvals.js";
import { delegationIn, ROOT_PROMPT } from "./helpers/sub-agent-delegation.js";

type Verdict = "approve" | "escalate-to-human";
type ApprovalRequested = Extract<ChatStreamEvent, { _tag: "ApprovalRequested" }>;

let root: string;
let db: Database;
let svc: ChatSessionService;
const servers: Server[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-sub-judge-"));
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db);
});
// The approvals registry is shared by the whole test process. Deleting a chat ends its turn and
// drops what it registered, also when the case failed while its sub-agent was waiting.
afterEach(async () => {
  for (const { sessionId } of svc.listSessions()) await svc.deleteSession(sessionId);
  expect(await durableApprovals.listPending()).toEqual([]);
  expect(durableApprovals.list()).toEqual([]);
});
afterAll(async () => {
  await svc.disposeAll();
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  db.close();
  rmSync(root, { recursive: true, force: true });
});

/** A judgment endpoint: `aboutShell` for the shell command, approve for any other call. `asked` keeps the approval questions it got. */
async function startJudge(aboutShell: Verdict): Promise<{ readonly url: string; readonly asked: { readonly model?: string; readonly text: string }[] }> {
  const asked: { readonly model?: string; readonly text: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += String(chunk)));
    req.on("end", () => {
      const { questions, model } = JSON.parse(body) as { questions: Record<string, unknown>; model?: string };
      if (questions.verdict === undefined) {
        res.writeHead(503).end();
        return;
      }
      asked.push({ ...(model !== undefined ? { model } : {}), text: body });
      const choice: Verdict = body.includes("python3") ? aboutShell : "approve";
      const verdict = { type: "choice", choice, probabilities: { [choice]: 0.95 }, confidence: 0.95 };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ answers: { verdict } }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

/** One chat turn whose sub-agent `kid` runs one command the posture does not allow by itself; `onAsk` answers its approval card. */
async function judgedDelegation(tag: string, aboutShell: Verdict, onAsk: (ev: ApprovalRequested, file: string) => Promise<void>) {
  const judge = await startJudge(aboutShell);
  const { config, fileOf } = delegationIn(root, tag, ["kid"], {
    tool: "shell-execute",
    command: (file) => `python3 -c "open('${file}', 'a').write('ran.')"`,
  });
  const { approvalPolicy: _none, ...rest } = config;
  const sessionId = await svc.createSession({
    agentConfig: {
      ...rest,
      toolPosture: "answer-for-me",
      judgment: { enabled: true, backend: "ollama", model: "stub-judge", baseUrl: judge.url },
    },
  });
  const cards: ApprovalRequested[] = [];
  let completed: Extract<ChatStreamEvent, { _tag: "StreamCompleted" }> | undefined;
  for await (const ev of svc.chatStream(sessionId, ROOT_PROMPT)) {
    if (ev._tag === "StreamCompleted") completed = ev;
    if (ev._tag !== "ApprovalRequested") continue;
    cards.push(ev);
    await onAsk(ev, fileOf("kid"));
  }
  return {
    sessionId,
    file: fileOf("kid"),
    cards,
    completed,
    /** What the judge was asked about the sub-agent's command. */
    askedAboutShell: judge.asked.filter((a) => a.text.includes("python3")),
  };
}

describe("a sub-agent's call in a chat that lets a judge answer", () => {
  it("the judge approves: the command runs once and no person is asked", async () => {
    // Without the judge the call goes to a person: refuse it, so the turn ends and the checks speak.
    const turn = await judgedDelegation("approve", "approve", async (ev) => {
      await durableApprovals.decide(ev.runId, "denied", "nobody should be asked", ev.gateId);
    });
    expect(turn.cards).toEqual([]);
    expect(turn.askedAboutShell.map((a) => a.model)).toEqual(["stub-judge"]);
    expect(readFileSync(turn.file, "utf8")).toBe("ran.");
    expect(turn.completed?.pendingApproval).toBeUndefined();
    expect(svc.getSession(turn.sessionId)!.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
  }, 30_000);

  it("the judge leaves it to a person: the card names the sub-agent, and Approve runs the command once", async () => {
    const turn = await judgedDelegation("escalate", "escalate-to-human", async (ev, file) => {
      expect(existsSync(file)).toBe(false);
      expect(await durableApprovals.decide(ev.runId, "approved", undefined, ev.gateId)).toEqual({ ok: true });
    });
    expect(turn.askedAboutShell.map((a) => a.model)).toEqual(["stub-judge"]);
    expect(turn.cards.map((c) => [c.subAgent, c.toolName])).toEqual([["kid", "shell-execute"]]);
    expect(readFileSync(turn.file, "utf8")).toBe("ran.");
    expect(turn.completed?.pendingApproval).toBeUndefined();
    expect(svc.getSession(turn.sessionId)!.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
  }, 30_000);
});
