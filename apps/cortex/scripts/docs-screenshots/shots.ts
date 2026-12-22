/**
 * Shot definitions. A shot = id, where it goes, honest caption and alt text, and a
 * `capture` that drives the page into the state to photograph. Add one here, run
 * `screenshots:docs --only <id>`. Rules: README.md.
 */
import type { Page } from "playwright-core";

export const VIEWPORT = { width: 1440, height: 900 } as const;

/**
 * Text that differs between runs (random ids, pids, secret tails, measured timings) is replaced with a
 * fixed value just before the screenshot. Add a rule when `--check-determinism` reports a changed shot.
 */
export const MASKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/pid \d+/, "pid 4242"],
  [/••••[0-9a-f]{4}/, "••••0000"],
  [/\b\d+ms\b/, "9ms"],
  [/\b\d+ ms\b/, "9 ms"],
  [/\b(guard-fired|llm-exchange)#\d+/, "$1#100"],
  [/\bRan \d+s\b/, "Ran 1s"],
  [/\bch-[0-9a-f]{8}\b/, "ch-0a1b2c3d"],
  [/\b0[0-9A-Z]{25}\b/, "01HZZZZZZZZZZZZZZZZZZZZZZZ"],
  [/\bchat-0[0-9A-Z]{7}\b/, "chat-01HZZZZZ"],
  [/\b01[0-9A-Z]{10}\b/, "01HZZZZZZZZZ"],
  [/TTFT \d+ms/, "TTFT 12ms"],
  [/\b\d+(\.\d+)? tok\/s/, "0 tok/s"],
  // Lab > Variables prints the server clock in the built-in list: the date stays, the minutes are fixed.
  [/(\{\{time\}\} = )\d\d:\d\d/, "$109:00"],
  [/(\{\{datetime\}\} = \d{4}-\d\d-\d\d )\d\d:\d\d/, "$109:00"],
];

export type Dataset = "empty" | "demo" | "board" | "chat" | "studio";

export interface ShotContext {
  readonly page: Page;
  readonly base: string;
  /** Id of a seeded chat by its name (see seed.ts). */
  sessionId(name: string): string;
  /** Id of the seeded run that ended failed (the step-budget run). */
  runId(): string;
  /** A value the `studio` seed printed (seed-studio-http.ts): `notesRun`, `rerunRun`, `workspace`, `sharedDocs`. */
  seeded(key: string): string;
}

/** A readability crop: a box in CSS px at 1x of the full capture, about 960x600, around the part that carries the story. */
export interface CropBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** One sentence for the manifest: what the crop shows (starts with a capital, ends with a period). */
  readonly shows: string;
}

export interface Shot {
  readonly id: string;
  /** `stable`: UI is final, captured by default. `pending`: UI still moving; only with `--only` or `--include-pending`. */
  readonly status: "stable" | "pending";
  readonly route: string;
  readonly caption: string;
  readonly alt: string;
  readonly width?: number;
  readonly height?: number;
  readonly scheme?: "dark" | "light";
  /**
   * `empty`: a Cortex with no data (first-run views). Default `demo`: the seeded one. `board`: the same seed as `demo`,
   * in its own run so shots that run agents (the plan Execute shot) cannot change what Beacon lists. `chat`: two chats,
   * one finished turn and one empty (seed-chat.ts). `studio`: finished desk runs, an eval set with results, budgets,
   * variables, toolsets and a rerun (seed-studio.ts, seed-studio-http.ts); no pending approval, so no desk-wide
   * approval bar sits over the page.
   */
  readonly dataset?: Dataset;
  /** `full`: motion on (the capture must then freeze the animation at a fixed frame). Default `reduced`. */
  readonly motion?: "reduced" | "full";
  /**
   * Text nodes matching this are hidden (display none). For a readout that appears only some of the time
   * (a speed shown once a timer resolved), which would change the layout between runs.
   */
  readonly hideText?: RegExp;
  /**
   * Keep the toast stack in the frame. Toasts are hidden by default: they cover content and most carry a run id.
   * Only for a toast whose text is the same on every run (the sticky "Approval needed" one).
   */
  readonly showToasts?: boolean;
  /** Also write `<id>--crop.webp`, a legible crop for small displays (the gallery). */
  readonly crop?: CropBox;
  /** Written to the manifest: how the shot was made, when that is not obvious. */
  readonly note?: string;
  capture(ctx: ShotContext): Promise<void>;
}

const settle = async (page: Page): Promise<void> => {
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(400);
};

/**
 * The run header's Speed tile exists only when timing resolved: hide the whole tile (label and value) so the header
 * lays out the same on every run. Masks and hideText run after capture, so a shot calls this itself.
 * A MutationObserver keeps it hidden if the tile renders after this point.
 */
const hideSpeedTile = async (page: Page): Promise<void> => {
  await page.evaluate(() => {
    const hide = (): void => {
      for (const el of Array.from(document.querySelectorAll("*"))) {
        if (el.children.length === 0 && el.textContent?.trim() === "Speed" && el.parentElement) el.parentElement.style.setProperty("display", "none");
      }
    };
    hide();
    new MutationObserver(hide).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
};

/** Open the seeded release-notes run (or its rerun) and wait for the trace. */
const openRun = async (page: Page, base: string, runId: string): Promise<void> => {
  await page.goto(`${base}/run/${runId}`);
  await page.getByText("Why it ended").waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: /^Iteration 1\b/ }).waitFor({ timeout: 20_000 });
  await hideSpeedTile(page);
};

/** Open a Lab builder section from the section list on the left. */
const openBuilderSection = async (page: Page, base: string, name: string | RegExp): Promise<void> => {
  await page.goto(`${base}/lab`);
  await page.getByRole("heading", { name: "Run this agent" }).waitFor();
  await page.getByRole("navigation").getByRole("button", { name }).first().click();
};

/** Select the connected `docs` server so its tools show (the failed one stays visible in the list). */
const openDocsServer = async (page: Page): Promise<void> => {
  await page.getByRole("button", { name: /^docs\b/ }).first().waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: /^docs\b/ }).first().click();
  await page.getByText("search_docs").first().waitFor({ timeout: 20_000 });
};

/** Open the Lab's hidden Import input with an in-memory file (the header's Import button opens the same input). */
const importAgentFileText = async (page: Page, name: string, text: string): Promise<void> => {
  await page.locator('input[type="file"][accept*="json"]').first().setInputFiles({ name, mimeType: "application/json", buffer: Buffer.from(text) });
};

/**
 * An Open Agent Spec file made elsewhere, for the import shot. Every value is made up and every URL is an
 * example.com one; the import only parses it (nothing is fetched). It carries what Cortex leaves out:
 * a description (no setting), secret references (never read from a file), a code tool with no code here,
 * an MCP server Cortex has not saved, and telemetry plus a Cortex URL (settings that send run data off the machine).
 */
const IMPORT_SPEC = {
  component_type: "Agent",
  id: "triage-bot",
  name: "triage-bot",
  agentspec_version: "26.1.2",
  description: "Sorts new issues by area and urgency.",
  system_prompt: "Label each new issue with an area and an urgency. Be brief.",
  llm_config: { component_type: "OpenAiConfig", id: "llm", name: "gpt", model_id: "gpt-4o-mini", api_key: { $component_ref: "llm.api_key" } },
  tools: [{ component_type: "ServerTool", id: "t1", name: "lookup_owner", inputs: [] }],
  toolboxes: [
    {
      component_type: "MCPToolBox",
      id: "mcp-tracker",
      name: "tracker",
      client_transport: { component_type: "SSETransport", id: "tr", name: "tr", url: "https://tracker.example.com/sse", sensitive_headers: { $component_ref: "tr.sensitive_headers" } },
    },
  ],
  metadata: {
    "reactive-agents": {
      schemaVersion: 1,
      config: {
        reactiveIntelligence: { telemetry: { enabled: true, endpoint: "https://collector.example.com" } },
        observability: { cortex: { url: "https://cortex.example.com" } },
      },
    },
  },
} as const;

export const SHOTS: readonly Shot[] = [
  {
    id: "chat-plan-card",
    status: "stable",
    route: "/chat",
    caption: "Plan mode: the agent proposes a plan, one line per step with the tool it will use. Edit it, then Execute.",
    alt: "Cortex chat in Plan mode showing an editable three-step plan with tool chips for file-read, before it is executed.",
    crop: { x: 380, y: 225, width: 960, height: 600, shows: "The editable plan card with its three steps, tool chips and the Execute button." },
    async capture({ page, base, sessionId }) {
      await page.goto(`${base}/chat?session=${sessionId("Prepare the 0.5.0 release notes")}`);
      await page.getByText("Reasoning only: nothing has run").waitFor();
      await settle(page);
    },
  },
  {
    id: "chat-plan-executed",
    status: "stable",
    route: "/chat",
    caption: "After Execute, each plan step runs and the to-do list ticks off as it finishes.",
    alt: "Cortex chat after a plan was executed: the agent's reply above and the to-do list below showing all three steps checked off.",
    async capture({ page, base, sessionId }) {
      await page.goto(`${base}/chat?session=${sessionId("Prepare the 0.5.0 release notes")}`);
      await page.getByText("Reasoning only: nothing has run").waitFor();
      // Plan-execute-reflect runs each step in its own (scripted) loop, so every step ends done. (Blueprint
      // needs a real model-free tool graph; Auto ran as a plain Execute turn with the scripted provider.)
      await page.getByRole("combobox", { name: "Execute strategy" }).click();
      await page.getByRole("option", { name: /Plan-execute-reflect/ }).click();
      await page.getByRole("button", { name: "Execute", exact: true }).first().click();
      const todo = page.getByRole("button", { name: /To-do 3\/3/ });
      await todo.waitFor({ timeout: 30_000 });
      await todo.click();
      await settle(page);
    },
  },
  {
    id: "chat-stopped-continue",
    status: "stable",
    route: "/chat",
    caption: "A durable run you stopped keeps its place. Continue resumes the same run without repeating finished work.",
    alt: "Cortex chat showing a 'Stopped by you' card under the agent's turn: the tool already done, a Continue button and a Retry button.",
    crop: { x: 380, y: 215, width: 960, height: 600, shows: "The agent's stopped turn and the Stopped by you card with the finished tool, Continue and Retry." },
    async capture({ page, base, sessionId }) {
      await page.goto(`${base}/chat?session=${sessionId("Audit the docs folder")}`);
      await page.getByRole("button", { name: "Continue" }).waitFor();
      await settle(page);
    },
  },
  {
    id: "tools-lab",
    status: "stable",
    route: "/lab#tools",
    caption: "Tools Lab: MCP servers with live connection status and each tool's input schema.",
    alt: "Cortex Tools Lab listing four MCP servers: two connected with their tools, one failed with its error, one asking for a sign-in.",
    crop: { x: 24, y: 180, width: 860, height: 420, shows: "The server list with each server's connection status, and the connected docs server's tools." },
    async capture({ page, base }) {
      await page.goto(`${base}/lab#tools`);
      await openDocsServer(page);
      await settle(page);
    },
  },
  {
    id: "tools-lab-narrow",
    status: "stable",
    route: "/lab#tools",
    width: 600,
    height: 900,
    caption: "The same Tools Lab at a narrow width.",
    alt: "Cortex Tools Lab at 600 pixels wide, MCP servers stacked in one column.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab#tools`);
      await openDocsServer(page);
      await settle(page);
    },
  },
  {
    id: "tools-lab-sign-in",
    status: "stable",
    route: "/lab#tools",
    caption: "An MCP server that needs an OAuth login says so, with a Sign in button. The login is shared with rax and every agent.",
    alt: "Cortex Tools Lab with the wiki MCP server selected: its OAuth row with a Sign-in required chip, the line 'This server asks you to sign in before it lists its tools.' and a Sign in button, above a banner that says to sign in, then Retry.",
    crop: { x: 356, y: 225, width: 1064, height: 260, shows: "The selected server's OAuth row with its Sign-in required chip and Sign in button, and the banner that says to sign in, then Retry." },
    note: "The wiki server is a loopback stub that answers every MCP request with 401 (fake-oauth-mcp.ts), so the sign-in itself never starts.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab#tools`);
      await page.getByRole("button", { name: /^wiki\b/ }).first().waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: /^wiki\b/ }).first().click();
      await page.getByTestId("server-sign-in").getByRole("button", { name: "Sign in", exact: true }).waitFor({ timeout: 20_000 });
      await page.getByText("This server asks you to sign in").first().waitFor();
      await settle(page);
    },
  },
  {
    id: "lab-export-agent-file",
    status: "stable",
    dataset: "empty",
    route: "/lab",
    caption: "Export: the Builder's agent as an Open Agent Spec agent file or as TypeScript. Keys and MCP credentials are named in the file, never written.",
    alt: "Cortex Lab Export dialog with the Agent file (JSON) format chosen, the agent file's JSON, a note that secrets are not in the file, and Copy and Download buttons.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab`);
      await page.getByRole("heading", { name: "Run this agent" }).waitFor();
      await page.locator("#builder-persistent-name").fill("release-notes-agent");
      await page.getByRole("button", { name: "Export", exact: true }).first().click();
      await page.getByRole("button", { name: "Agent file (JSON)" }).click();
      await page.getByText("An Open Agent Spec agent file").first().waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: /Download release-notes-agent\.agent\.json/ }).waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "lab-import-notes",
    status: "stable",
    dataset: "empty",
    route: "/lab",
    caption: "Import: an agent file loads into the Builder, and Cortex lists what it did not carry over: code tools, unsaved MCP servers, secrets, settings that send run data off the machine, and fields with no setting.",
    alt: "Cortex Lab after importing triage-bot.agent.json: a dialog listing what did not carry over: a code tool, an MCP server not saved in Cortex, a secret reference left empty, the telemetry and Cortex URL settings left out, and a description field with no setting.",
    note: "The imported file is a made-up Open Agent Spec agent (IMPORT_SPEC in shots.ts) with example.com URLs; importing only parses it.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab`);
      await page.getByRole("heading", { name: "Run this agent" }).waitFor();
      await importAgentFileText(page, "triage-bot.agent.json", JSON.stringify(IMPORT_SPEC, null, 2));
      await page.getByText("Imported triage-bot.agent.json").first().waitFor({ timeout: 20_000 });
      await page.getByText("Settings that send run data off this machine").first().waitFor();
      await settle(page);
    },
  },
  {
    id: "channels-hub",
    status: "stable",
    route: "/lab#channels",
    height: 1500,
    caption: "Channels hub: Telegram, Signal and webhook channels, the agent each one routes to, and who may talk to it.",
    alt: "Cortex channels hub with three channels, their routes to a saved agent, and access settings.",
    crop: { x: 20, y: 335, width: 960, height: 600, shows: "The channel list with its add buttons and the first channel's settings." },
    async capture({ page, base }) {
      await page.goto(`${base}/lab#channels`);
      await page.getByText("Support (Telegram)").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "beacon",
    status: "stable",
    dataset: "empty",
    motion: "full",
    route: "/",
    caption: "Beacon, the first view of a new Cortex: the neural mark with calm sonar rings while it waits for your first agent.",
    alt: "Cortex Beacon first-run view: the neural mark in the middle of the page, 'Welcome to Cortex', and buttons to open a chat, build an agent or connect an app.",
    note: "Motion on; every CSS animation is paused at 2.0 s so the frame is the same on every run. beacon-still is the reduced-motion version.",
    async capture({ page, base }) {
      await page.goto(`${base}/`);
      await page.getByText("Waiting for your first agent").waitFor();
      await settle(page);
      await freezeAnimations(page, 2000);
    },
  },
  {
    id: "beacon-still",
    status: "stable",
    dataset: "empty",
    motion: "reduced",
    route: "/",
    caption: "The same Beacon view with reduced motion: the neural mark at rest.",
    alt: "Cortex Beacon first-run view with the neural mark at rest and no animation.",
    note: "prefers-reduced-motion emulation; animations disabled at capture.",
    async capture({ page, base }) {
      await page.goto(`${base}/`);
      await page.getByText("Waiting for your first agent").waitFor();
      await settle(page);
    },
  },
  {
    id: "lab-run-panel",
    status: "stable",
    route: "/lab",
    caption: "Lab builder: set the model and tools on the left, name the agent and run it from the panel on the right.",
    alt: "Cortex Lab builder with the Model section open and the Run this agent panel showing the name, task, a summary, and the Save and run and Save buttons fully visible.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab`);
      await page.getByRole("heading", { name: "Run this agent" }).waitFor();
      await page.locator("#builder-persistent-name").fill("release-notes-agent");
      await page.getByPlaceholder("Describe what the agent should do").fill("Read CHANGELOG.md and draft short release notes.");
      // Clipping check (reported, not fatal): the primary button must sit fully inside the page.
      const box = await page.getByRole("button", { name: /Save and run/ }).boundingBox();
      const vw = page.viewportSize()?.width ?? 0;
      if (!box || box.x < 0 || box.x + box.width > vw) console.warn(`CHECK lab-run-panel: Save and run is clipped (box ${JSON.stringify(box)}, viewport ${vw})`);
      else console.log(`CHECK lab-run-panel: Save and run fully visible (x ${Math.round(box.x)}..${Math.round(box.x + box.width)} of ${vw})`);
      await settle(page);
    },
  },
  {
    id: "lab-calibration",
    status: "stable",
    route: "/lab",
    caption: "Lab, Reliability: learned and community calibration are two switches, both off until you turn them on.",
    alt: "Cortex Lab builder Reliability section with the Learned calibration and Community calibration checkboxes both unchecked and a note that they are off by default.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab`);
      await page.getByText("Reliability", { exact: true }).first().click();
      await page.getByText("Learned calibration").waitFor();
      await settle(page);
    },
  },
  {
    id: "lab-durable-runs",
    status: "stable",
    route: "/lab",
    caption: "Lab, Execution: durable runs are on by default in Cortex, so a Stop or a crash leaves a run you can continue.",
    alt: "Cortex Lab builder Execution section with the Durable execution switch on and its hint, 'On by default'.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab`);
      await page.getByText("Execution", { exact: true }).first().click();
      await page.getByText("Durable execution").first().waitFor();
      await settle(page);
    },
  },
  {
    id: "model-calibration",
    // The page labels learned values "applied only when learned calibration is on" only when it HAS learned values.
    // seed.ts writes synthetic observations and a calibration.db row for qwen3:14b (a model with a shipped calibration)
    // into the demo HOME, so the label shows.
    status: "stable",
    route: "/models/ollama/qwen3:14b",
    height: 1500,
    caption: "A model's page: capabilities, measured speed and spend, and how the harness adapts to it. Learned values are marked as applied only when learned calibration is on.",
    alt: "Cortex model page for qwen3:14b showing capabilities and the Calibration section, where values learned from recorded runs are labelled as applied only when learned calibration is on, next to the shipped values.",
    crop: { x: 240, y: 850, width: 960, height: 600, shows: "The Calibration section, each setting marked Shipped or Learned, with the note that learned values apply only when learned calibration is on." },
    note: "Synthetic calibration data seeded into the demo home: a shipped calibration plus 8 recorded run observations (seed.ts).",
    async capture({ page, base }) {
      await page.goto(`${base}/models/ollama/${encodeURIComponent("qwen3:14b")}`);
      await page.getByText("How the harness adapts to this model").waitFor();
      await settle(page);
    },
  },
  {
    id: "chat-approval-card",
    status: "stable",
    route: "/chat",
    caption: "A tool that needs approval pauses the run and shows exactly what it will do. Nothing runs until you approve.",
    alt: "Cortex chat with a Waiting on you card for a file-write call showing its path and content parameters, with Approve, Deny and Dismiss buttons.",
    async capture({ page, base, sessionId }) {
      await page.goto(`${base}/chat?session=${sessionId("Publish the release notes")}`);
      await page.getByText("Waiting on you").first().waitFor();
      await page.getByText("Show full parameters").click();
      await settle(page);
    },
  },
  {
    id: "chat-stop-cause",
    status: "stable",
    route: "/chat",
    caption: "When a run ends early, the chat says why in plain words. Retry runs it again; Adjust lets it continue with more iterations.",
    alt: "Cortex chat showing a run that stopped at its iteration limit: the turn marked did not finish, and a 'Ran out of budget' card with the work already done, a Retry button and an Adjust button.",
    async capture({ page, base, sessionId }) {
      await page.goto(`${base}/chat?session=${sessionId("Summarise every open issue")}`);
      await page.getByText("Ran out of budget").waitFor();
      await settle(page);
    },
  },
  {
    id: "run-cause",
    status: "stable",
    route: "/run/:runId",
    caption: "The run view's Why it ended card: the cause, who is at fault, what to try, and the steps that decided it.",
    alt: "Cortex run view for a run that hit its iteration limit, with the Why it ended card open: cause, what to try, decisive steps, and the trace below.",
    crop: { x: 16, y: 360, width: 984, height: 540, shows: "The Why it ended card: the cause, what to try and the decisive steps." },
    note: "Diagnosis is the framework's (same engine as rax-diagnose cause) on a scripted run that was cut at its step limit. The per-loop speed readout (tok/s, first-token time) appears only when timing resolved, so it is hidden in the trace rows to keep the layout identical between runs.",
    hideText: /tok\/s · TTFT/,
    async capture({ page, base, runId }) {
      await page.goto(`${base}/run/${runId()}`);
      await page.getByText("Why it ended").waitFor({ timeout: 20_000 });
      await page.getByText("Decisive steps").waitFor();
      await settle(page);
      await hideSpeedTile(page);
    },
  },
  {
    id: "beacon-board",
    status: "stable",
    dataset: "board",
    route: "/",
    caption: "Beacon with agents: every agent the desk has seen, with its status, where it came from, its last line, model and tokens. A pending approval follows you as a toast on every page.",
    alt: "Cortex Beacon Board view listing three demo agents: one paused on an approval, one that ran out of its step budget and one stopped by the person. An Approval needed toast in the corner shows the waiting file-write call with Approve and Deny buttons.",
    showToasts: true,
    async capture({ page, base }) {
      await page.goto(`${base}/`);
      await page.getByText("Needs you").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "beacon-field",
    status: "stable",
    dataset: "board",
    route: "/?view=field",
    caption: "Beacon's Field view: status chips and search above, the same agents as draggable nodes with status, run time, tokens and model, and a legend counting agents by status.",
    alt: "Cortex Beacon Field view: a filter bar with status chips and a search box, three agent nodes on a dot grid showing status, run time, tokens and model, and a status legend underneath.",
    async capture({ page, base }) {
      await page.goto(`${base}/?view=field`);
      await page.getByText("Needs you").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "chat-session",
    status: "stable",
    dataset: "chat",
    route: "/chat",
    caption: "A finished chat turn: the tool the agent called, its answer, and the actions under the reply.",
    alt: "Cortex chat with one finished turn: the user's question, the file-read tool call, the assistant's markdown answer and the row of actions under it.",
    async capture({ page, base, sessionId }) {
      await page.goto(`${base}/chat?session=${sessionId("Summarise the changelog")}`);
      await page.getByText("The latest release is").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "chat-composer",
    status: "stable",
    dataset: "chat",
    route: "/chat",
    caption: "The chat composer: quick-bar chips for the model, tools and step limit, the message box, and the attach, dictate, voice and prompt buttons.",
    alt: "Cortex chat composer in a new chat: quick-bar chips, the message box with its keyboard hints, the Plan and Execute switch, and the attach, dictate, voice mode and prompt library buttons.",
    crop: { x: 370, y: 650, width: 960, height: 250, shows: "The composer: quick-bar chips, Config, the message box, the Plan and Execute switch and the action buttons." },
    async capture({ page, base, sessionId }) {
      await page.goto(`${base}/chat?session=${sessionId("New chat")}`);
      await page.getByPlaceholder("Message the agent").waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "chat-config-popover",
    status: "stable",
    dataset: "chat",
    route: "/chat",
    caption: "The Config menu: one list for the chat's commands and settings. Each setting shows its current value, and typing / opens the same list.",
    alt: "Cortex chat with the Config menu open above the composer: a list of commands such as compact, clear, fork and rewind, then settings such as model and provider with their current values.",
    crop: { x: 370, y: 350, width: 960, height: 550, shows: "The Config menu open above the composer, with commands and settings and their current values." },
    note: "Config opens the composer's slash-command list (the same one typing / opens); the older grouped popover no longer exists.",
    async capture({ page, base, sessionId }) {
      await page.goto(`${base}/chat?session=${sessionId("New chat")}`);
      await page.getByPlaceholder("Message the agent").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Config" }).click();
      await page.getByText("/provider").first().waitFor({ timeout: 10_000 });
      await settle(page);
    },
  },
  {
    id: "settings-voice",
    status: "stable",
    dataset: "empty",
    route: "/settings#voice",
    caption: "Settings, Voice: the listening and reading engines, mic behaviour, language and speed. Browser engines need nothing installed.",
    alt: "Cortex Settings page at the Voice section: section list on the left, then one row per voice setting such as Listening engine, Mic button, Language and Reading engine.",
    async capture({ page, base }) {
      await page.goto(`${base}/settings#voice`);
      await page.getByText("Listening engine").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "settings-providers",
    status: "stable",
    dataset: "empty",
    route: "/settings#providers",
    caption: "Settings, Providers: one row per cloud provider with its key state, and buttons to add a key, test it and list its models. This demo has no keys.",
    alt: "Cortex Settings page at the Providers section: rows for Anthropic, OpenAI, Google Gemini, Groq and xAI, each reading No key with Models, Add key and Test buttons.",
    async capture({ page, base }) {
      await page.goto(`${base}/settings#providers`);
      await page.getByText("API keys for cloud providers").first().waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Add key" }).first().waitFor();
      await settle(page);
    },
  },
  {
    id: "evals-set",
    status: "stable",
    dataset: "studio",
    route: "/evals",
    caption: "Evals: a set of saved cases with its pass rate over time. Each case shows its latest verdict, and Regressed when it passed before and does not now.",
    alt: "Cortex Evals page with the Release notes set: a pass-rate chart with two bars, Run set and Run with changes buttons, and three cases, two Passed and one Failed and marked Regressed.",
    crop: { x: 380, y: 430, width: 960, height: 400, shows: "The Run set buttons and the three cases with their verdicts, expectation counts and checks passed." },
    note: "Three cases pinned from seeded desk runs and run twice on the scripted provider. One case's iteration limit was tightened between the two set runs, so its second result is a real Failed.",
    async capture({ page, base }) {
      await page.goto(`${base}/evals`);
      await page.getByText("Pass rate over time").waitFor({ timeout: 20_000 });
      await page.getByText("Regressed").first().waitFor();
      await settle(page);
    },
  },
  {
    id: "evals-case-results",
    status: "stable",
    dataset: "studio",
    route: "/evals",
    caption: "An eval case: its expectations, and each result with every check marked Passed or Failed, the iterations and cost, and links to the run and to a compare with the saved run.",
    alt: "Cortex Evals page with the case drawer open for Names the licence: two expectations, then two results, the newest Failed because the run used 2 iterations against a limit of 1, the older one Passed.",
    async capture({ page, base }) {
      await page.goto(`${base}/evals`);
      await page.getByText("Pass rate over time").waitFor({ timeout: 20_000 });
      await page.getByText("Names the licence", { exact: true }).first().click();
      await page.getByText("Results (2)").waitFor({ timeout: 20_000 });
      await page.getByText("Compare with the saved run").first().waitFor();
      await settle(page);
    },
  },
  {
    id: "evals-save-case",
    status: "stable",
    dataset: "studio",
    route: "/run/:runId",
    caption: "Save as eval case, from a run's More actions menu: the task and config are kept without credentials, and you write the expectations the run must keep meeting.",
    alt: "Cortex run view with the Save as eval case drawer open: the case set, the case name, the task, a summary of the config, the run and its answer, and one suggested expectation, Calls tool file-read.",
    async capture({ page, base, seeded }) {
      await openRun(page, base, seeded("notesRun"));
      await page.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: /Save as eval case/ }).click();
      await page.getByText("Expectations").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "budgets",
    status: "stable",
    dataset: "studio",
    route: "/settings#budgets",
    caption: "Budgets: a USD limit per run, day or month for all runs, one agent or one model. Each shows its spend, state, reset time and pace.",
    alt: "Cortex Settings at the Budgets section: a daily budget for all runs marked Near limit, monthly budgets for one model and one agent marked On track, and a per-run cap, each with an On switch.",
    crop: { x: 426, y: 56, width: 800, height: 610, shows: "The budget list: the daily budget near its limit with its pace, two monthly budgets and the per-run cap." },
    note: "The spend is synthetic: seed-studio.ts writes four made-up priced rows into the spend archive, because the scripted provider is free and never counts toward a budget. No model was called. The reset time and pace depend on the time of day (UTC) of the capture.",
    async capture({ page, base }) {
      await page.goto(`${base}/settings#budgets`);
      await page.getByText("Daily budget for all runs").first().waitFor({ timeout: 20_000 });
      await page.getByText("Near limit").first().waitFor();
      await page.locator("#budgets").scrollIntoViewIfNeeded();
      await page.evaluate(() => document.getElementById("budgets")?.scrollIntoView({ block: "start" }));
      await settle(page);
    },
  },
  {
    id: "costs-budget-banner",
    status: "stable",
    dataset: "studio",
    route: "/runs/costs",
    caption: "Costs: where tokens and spend go, with the same budgets and a banner when one is near its limit. The top bar carries a badge too.",
    alt: "Cortex Costs page: a banner saying the daily budget for all runs is near its limit, the budget list, and the spend, tokens and model-call totals of the recent runs, with a Budget near limit badge in the top bar.",
    note: "Same synthetic spend as the budgets shot. The runs listed are the scripted demo runs, which are free (local).",
    async capture({ page, base }) {
      await page.goto(`${base}/runs/costs`);
      await page.getByText("is near its limit").first().waitFor({ timeout: 20_000 });
      await page.getByText("Model calls").first().waitFor();
      await settle(page);
    },
  },
  {
    id: "runs-list",
    status: "stable",
    dataset: "studio",
    route: "/runs",
    caption: "Runs: every run the desk has recorded, with its status, model, iterations, tokens and cost.",
    alt: "Cortex Runs page listing the demo's finished runs of the release-notes agent, each with its status, model, iterations and tokens.",
    async capture({ page, base }) {
      await page.goto(`${base}/runs`);
      await page.getByText("release-notes-agent").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "run-finished",
    status: "stable",
    dataset: "studio",
    route: "/run/:runId",
    caption: "The run view of a finished run: the header's vitals and actions, the answer, why it ended, and the trace with one row per iteration.",
    alt: "Cortex run view for a finished release-notes run: Rerun, Edit and rerun and Export in the header, duration, tokens, cost and iterations, the markdown answer, a Why it ended card reading Finished normally, and three iteration rows.",
    hideText: /tok\/s · TTFT/,
    async capture({ page, base, seeded }) {
      await openRun(page, base, seeded("notesRun"));
      await settle(page);
    },
  },
  {
    id: "run-rerun-drawer",
    status: "stable",
    dataset: "studio",
    route: "/run/:runId",
    caption: "Rerun with changes: the same task and saved config as a new run, with one thing changed. What will change lists each setting against the original.",
    alt: "Cortex run view with the Rerun with changes drawer open: Provider, Model, Reasoning strategy and Iteration cap fields, and a What will change summary showing the iteration cap going from 8 to 4.",
    crop: { x: 960, y: 0, width: 480, height: 620, shows: "The Rerun drawer with its four settings and the What will change summary." },
    async capture({ page, base, seeded }) {
      await openRun(page, base, seeded("notesRun"));
      await page.getByRole("button", { name: "Rerun with changes" }).click();
      await page.getByText("What will change").waitFor({ timeout: 20_000 });
      await page.locator("#rr-cap").fill("4");
      await page.getByText("Nothing. Rerun repeats the original exactly.").waitFor({ state: "detached" });
      await settle(page);
    },
  },
  {
    id: "run-fork-drawer",
    status: "stable",
    dataset: "studio",
    route: "/run/:runId",
    caption: "Fork from here: a new run from the saved state after one iteration, with an instruction you can edit. Every model call after that point is made again.",
    alt: "Cortex run view with the Fork from iteration 2 drawer open: Provider, Model, Reasoning strategy, Iteration cap and an Instruction field holding an edited task, above the What will change summary.",
    async capture({ page, base, seeded }) {
      await openRun(page, base, seeded("notesRun"));
      await page.getByRole("button", { name: /^Iteration 2\b/ }).click();
      await page.getByRole("button", { name: "Fork from here" }).first().click();
      await page.getByText("Fork from iteration 2").waitFor({ timeout: 20_000 });
      await page.getByRole("dialog").getByRole("textbox").last().fill("Draft release notes for 0.5.0 from CHANGELOG.md. Keep it to two bullets.");
      await page.getByText("Nothing. Fork repeats the original exactly.").waitFor({ state: "detached" });
      await settle(page);
    },
  },
  {
    id: "run-lineage",
    status: "stable",
    dataset: "studio",
    route: "/run/:runId",
    caption: "Lineage: a rerun names the run it came from and what changed, with a Compare link to the pair.",
    alt: "Cortex run view of a rerun: the header reads Rerun of, the origin run's id and the changed iteration cap, with a Compare link, above the run's vitals, answer and trace.",
    hideText: /tok\/s · TTFT/,
    async capture({ page, base, seeded }) {
      await openRun(page, base, seeded("rerunRun"));
      await page.getByText("Rerun of").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "runs-compare",
    status: "stable",
    dataset: "studio",
    route: "/runs/compare",
    caption: "Compare runs: the origin and its rerun side by side, with what differs between them.",
    alt: "Cortex Compare runs page showing the release-notes run beside its rerun: status, model, iterations, tokens and cost for each, and the differences between the two.",
    hideText: /tok\/s · TTFT/,
    async capture({ page, base, seeded }) {
      await page.goto(`${base}/runs/compare?a=${seeded("notesRun")}&b=${seeded("rerunRun")}`);
      await page.getByText("release-notes-agent").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "lab-variables",
    status: "stable",
    dataset: "studio",
    route: "/lab#variables",
    caption: "Lab, Variables: global values used as {{name}} tokens, with how many agents and prompts use each. A secret shows only that it is set.",
    alt: "Cortex Lab Variables tab listing five variables: a secret marked set and four others with their types and usage counts. The secret is selected and its value reads Set (hidden). The built-in variables are listed underneath.",
    note: "The secret's value is a placeholder string sealed in the demo key store; the browser gets only its state.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab#variables`);
      await page.getByText("5 variables").waitFor({ timeout: 20_000 });
      await page.getByText("Set (hidden)").waitFor();
      await page.getByText("Built-in variables").waitFor();
      await settle(page);
    },
  },
  {
    id: "lab-variable-editor",
    status: "stable",
    dataset: "studio",
    route: "/lab#variables",
    caption: "The variable editor: a name, a type, a value and a description, and a Secret switch for credentials.",
    alt: "Cortex Lab Variables tab with the editor open for the audience variable: its name, the type One of a list with three options, the value developers and its description.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab#variables`);
      await page.getByText("5 variables").waitFor({ timeout: 20_000 });
      await page.getByText("{{audience}}").first().click();
      await page.getByRole("button", { name: "Edit" }).first().click();
      await page.getByText("Description").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "tools-toolsets",
    status: "stable",
    dataset: "studio",
    route: "/lab#tools",
    caption: "Tools, Toolsets: named bundles of tools, built-in toolsets and MCP servers that you pick by name in the Builder, chat and saved prompts.",
    alt: "Cortex Lab Tools tab on the Toolsets sub-tab: three toolsets, docs-research, issue-triage and release-writer, each with its members, and the selected toolset's tools and server.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab#tools`);
      await page.getByRole("tab", { name: /^Toolsets/ }).click();
      await page.getByText("3 toolsets").waitFor({ timeout: 20_000 });
      await page.getByText("release-writer").first().click();
      await page.getByText("Pick it by name in the chat").waitFor();
      await settle(page);
    },
  },
  {
    id: "tools-toolset-editor",
    status: "stable",
    dataset: "studio",
    route: "/lab#tools",
    caption: "The toolset editor: add tools and built-in toolsets, attach a whole MCP server, or open a server and tick only the tools you want.",
    alt: "Cortex toolset editor for release-writer: its name, the picked tools, and the MCP server list with the docs server opened to a tool checklist showing 2 of 3 chosen.",
    async capture({ page, base }) {
      await page.goto(`${base}/lab#tools`);
      await page.getByRole("tab", { name: /^Toolsets/ }).click();
      await page.getByText("3 toolsets").waitFor({ timeout: 20_000 });
      await page.getByText("release-writer").first().click();
      await page.getByRole("button", { name: "Edit" }).first().click();
      await page.getByText("What this toolset brings").waitFor({ timeout: 20_000 });
      // A server with chosen tools may open by itself: expand it only when it is closed.
      const expand = page.getByRole("button", { name: "Expand docs tools" });
      if ((await expand.count()) > 0) await expand.first().click();
      await page.getByText("search_docs").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "lab-tools-section",
    status: "stable",
    dataset: "studio",
    route: "/lab",
    height: 1280,
    caption: "Lab builder, Tools: tool disclosure, quick picks for built-in tools and your toolsets, and MCP servers you can cut down to single tools.",
    alt: "Cortex Lab builder Tools section: the tool disclosure setting, quick-pick chips with the release-writer toolset pressed, and the MCP server list with the docs server opened to its tool checklist.",
    async capture({ page, base }) {
      await openBuilderSection(page, base, /^Tools\b/);
      await page.getByText("Quick picks").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: /^release-writer/ }).click();
      await page.getByRole("button", { name: "Expand docs tools" }).first().click();
      await page.getByText("search_docs").first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "lab-shell-workspace",
    status: "stable",
    dataset: "studio",
    route: "/lab",
    caption: "Lab builder, Shell and workspace: the directory the agent works in, extra directories beside it (read only unless you say otherwise), and the host shell switch.",
    alt: "Cortex Lab builder Shell and workspace section: a Workspace path, an Extra directories list with one read-only folder, and the Full host shell checkbox unchecked under its warning.",
    note: "The paths are folders of the temp demo directory.",
    async capture({ page, base, seeded }) {
      await openBuilderSection(page, base, "Shell and workspace");
      await page.getByRole("combobox", { name: "Workspace" }).fill(seeded("workspace"));
      await page.getByRole("combobox", { name: "Workspace" }).press("Enter");
      await page.getByRole("textbox", { name: "Extra directory path" }).fill(seeded("sharedDocs"));
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await page.getByRole("button", { name: /^Remove / }).waitFor({ timeout: 20_000 });
      // Adding moves focus to the new row's Remove button, which shows its tooltip: take focus and the pointer away.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
      await page.mouse.move(700, 850);
      await settle(page);
    },
  },
  {
    id: "lab-judgment",
    status: "stable",
    dataset: "studio",
    route: "/lab",
    caption: "Lab builder, Judgment: the backend for typed judgments, and which one is active when you choose none.",
    alt: "Cortex Lab builder Judgment section with Use a judgment backend checked: the Backend set to Automatic, a line saying the agent's own model is active because no TypeSafe key is saved and that its answers are uncalibrated, and optional Model, Timeout and Base URL fields.",
    async capture({ page, base }) {
      await openBuilderSection(page, base, "Judgment");
      await page.getByRole("heading", { name: "Judgment", level: 2 }).waitFor({ timeout: 20_000 });
      await page.getByRole("checkbox", { name: /Use a judgment backend/ }).check();
      await settle(page);
    },
  },
  {
    id: "autonomics-workspace",
    status: "stable",
    dataset: "studio",
    route: "/autonomics",
    caption: "Autonomics & Reflexes: persistent agents with identity, SOUL instructions, ToolPolicyGate posture, and attached stimulus-driven Reflexes.",
    alt: "Cortex Autonomics page showing research-bot and release-scout autonomics with their policy postures, model assignments, and Reflex tabs.",
    crop: {
      x: 180,
      y: 70,
      width: 1080,
      height: 675,
      shows: "The Autonomics workspace header, tabs for Autonomics and Reflexes, and configured autonomic cards.",
    },
    async capture({ page, base }) {
      await page.goto(`${base}/autonomics`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: /Autonomics/i }).first().waitFor({ timeout: 20_000 });
      await settle(page);
    },
  },
  {
    id: "reflexes-panel",
    status: "stable",
    dataset: "studio",
    route: "/autonomics#reflexes",
    caption: "Reflexes: stimulus-driven arcs with zero-token gating, next-run schedules, last verdicts, and 0-token suppression counters.",
    alt: "Cortex Reflexes panel listing scheduled, connector-watch, and event reflexes with Next run, Last verdict, and Suppressed 0 tok badges.",
    crop: {
      x: 180,
      y: 80,
      width: 1080,
      height: 675,
      shows: "The Reflexes list showing stimulus kinds, next run, last verdict, and 0-token suppression history.",
    },
    async capture({ page, base }) {
      await page.goto(`${base}/autonomics`, { waitUntil: "domcontentloaded" });
      await page.getByRole("tab", { name: /Reflexes/i }).first().click();
      await settle(page);
    },
  },
  {
    id: "reflex-studio-modal",
    status: "stable",
    dataset: "studio",
    route: "/autonomics",
    caption: "New Reflex Studio: 2-column canvas pairing the reflex prompt on the left with the Live Reflex Arc strip, stimulus mode, delivery target, and Zero-Token Gate on the right.",
    alt: "Cortex 2-column New Reflex Studio modal showing the reflex title and prompt canvas on the left and the Stimulus to 0-tok Gate to Autonomic to Delivery arc strip on the right.",
    crop: {
      x: 210,
      y: 60,
      width: 1020,
      height: 760,
      shows: "The balanced 2-column Reflex Studio modal with the Live Reflex Arc strip and Zero-Token Gate controls.",
    },
    async capture({ page, base }) {
      await page.goto(`${base}/autonomics`, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: /New reflex/i }).first().click();
      await settle(page);
    },
  },
  {
    id: "chat-inspector-studio",
    status: "stable",
    dataset: "chat",
    route: "/chat",
    caption: "Glass-Box Studio: multi-turn Chat paired with the live Inspector showing Context pressure, Receipt, Entropy, and Run trace.",
    alt: "Cortex Chat view with the right-hand Inspector open alongside a tool-calling conversation.",
    crop: {
      x: 220,
      y: 50,
      width: 1200,
      height: 780,
      shows: "The Chat thread side by side with the live Inspector panel.",
    },
    async capture({ page, base }) {
      await page.goto(`${base}/chat`, { waitUntil: "domcontentloaded" });
      await page.getByText("Summarise the changelog", { exact: false }).first().click();
      await settle(page);
    },
  },
];

/** Pause every CSS animation at a fixed time (JS-driven motion is not covered; compare runs to confirm). */
async function freezeAnimations(page: Page, atMs: number): Promise<void> {
  await page.evaluate((t) => {
    for (const a of document.getAnimations()) {
      a.pause();
      a.currentTime = t;
    }
  }, atMs);
  await page.waitForTimeout(100);
}
