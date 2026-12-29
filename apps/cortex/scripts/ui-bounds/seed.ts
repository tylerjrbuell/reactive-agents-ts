/**
 * Seeds the UI-bounds Cortex (same db file the demo server reads): one finished tool-calling chat (the page
 * the checks load) and three chats paused on a `file-write` approval, so the desk shows the collapsed
 * "N approvals need you" toast while the tool-calling chat is on screen. Scripted `test` provider, offline
 * tools, no keys. Runs BEFORE the server starts (the server restores pending approvals on boot).
 *
 * Own seed, not `docs-screenshots/seed*.ts`: those fix the ids and counts the docs manifest depends on.
 * Prints one JSON object: `{ "finished": "<session id>" }`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

if (!process.env.DEMO_DIR) throw new Error("DEMO_DIR is required");
const demoDir = resolve(process.env.DEMO_DIR);
// Fail closed, same rule as the docs seeds: the process must have been spawned with HOME=DEMO_DIR.
if (homedir() !== demoDir) throw new Error(`os.homedir() is ${homedir()}, expected ${demoDir}: spawn with HOME=$DEMO_DIR`);
process.env.HOME = demoDir;
process.env.REACTIVE_AGENTS_RUNS_DIR = join(demoDir, "runs");

const workspace = join(demoDir, "workspace");
mkdirSync(workspace, { recursive: true });
writeFileSync(join(workspace, "CHANGELOG.md"), "# Changelog\n\n## 0.4.0\n- Faster startup\n- Fix flaky retry\n");

const { createCortexRuntime } = await import("../../server/runtime.js");
const { ChatSessionService } = await import("../../server/services/chat-session-service.js");

const rt = createCortexRuntime({ port: 0, dbPath: join(demoDir, "cortex", "cortex.db"), openBrowser: false });
const svc = new ChatSessionService(rt.rawDb, { ingestLayer: rt.ingestLayer });
const common = { provider: "test", model: "demo-model", enableTools: true, tools: ["file-read"], workspace, maxIterations: 8 } as const;

// Three durable turns, each paused on an approval: at least two are needed for the collapsed multi-approval toast.
const APPROVAL_CHATS = ["Publish the release notes", "Publish the changelog", "Publish the migration guide"] as const;
for (const name of APPROVAL_CHATS) {
  const id = await svc.createSession({
    name,
    agentConfig: {
      ...common,
      tools: ["file-read", "file-write"],
      durableRuns: { enabled: true, dir: join(demoDir, "durable-approvals"), approvalTools: ["file-write"] },
      testScenario: [
        { toolCall: { name: "file-write", args: { path: "RELEASE_NOTES.md", content: "# 0.5.0\n\n- Faster startup\n- Fixed a flaky retry\n" } } },
        { text: "Published." },
      ],
    },
  });
  for await (const _ of svc.chatStream(id, `${name}.`)) { /* drained at the pause */ }
}

// The page under test: a finished turn with a tool call, the answer and the action row.
const finished = await svc.createSession({
  name: "Summarise the changelog",
  agentConfig: {
    ...common,
    testScenario: [
      { toolCall: { name: "file-read", args: { path: "CHANGELOG.md" } } },
      { text: "The latest release is **0.4.0**. It has two changes:\n\n- Faster startup\n- A fix for a flaky retry\n\nNothing in it needs a migration." },
    ],
  },
});
for await (const _ of svc.chatStream(finished, "What changed in the latest release? Read the changelog.")) { /* drained */ }

console.log(JSON.stringify({ finished }, null, 2));
await svc.disposeAll();
process.exit(0);
