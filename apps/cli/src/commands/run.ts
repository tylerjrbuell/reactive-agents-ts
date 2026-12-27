import {
  ReactiveAgents,
  agentConfigToBuilder,
  type AgentConfig,
  type ReactiveAgent,
  type ReactiveAgentBuilder,
} from "@reactive-agents/runtime";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { createSpinner, kv, muted, fail, section, info, hint, warn, formatCost } from "../ui.js";
import { VALID_PROVIDERS, isValidProvider, providerList, type Provider } from "../providers.js";
import { admitCliAgentFile, admitTrust, mcpConfigTrust, needsTrust, terminalPrompt } from "../agent-file.js";
import { checkOrPromptWorkspaceTrust } from "../workspace-trust.js";
import { formatRunConfigParityError, validateRunAgentConfig } from "../run-config-parity.js";
import {
  APPROVE_MODES,
  NO_RUN_POLICY_FLAGS,
  isApproveMode,
  makeCliApprover,
  resolveRunPolicy,
  type RunPolicyFlags,
} from "../run-policy.js";
import {
  missingProviderKeyError,
  resolveCliProviderKey,
  storedKeyNotice,
  withStoredProviderKey,
} from "../provider-keys.js";
import {
  EXIT_CODES,
  attachProcessContract,
  exitCodeFor,
  exitUsageError,
  isTerminalEvent,
  readStdinTask,
  type TerminalStreamEvent,
} from "../process-contract.js";

const DEFAULT_CORTEX_URL = "http://127.0.0.1:4321";

/** Longest `--events jsonl` waits after the stream ends for the run's `RunCostFinalized` line. */
const COST_EVENT_WAIT_MS = 5000;

interface MCPConfigFile {
  servers: Array<{
    name: string;
    transport: "stdio" | "sse" | "websocket";
    command?: string;
    args?: string[];
    endpoint?: string;
  }>;
}

function readErrorCause(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  if (err.cause !== undefined) {
    return err.cause instanceof Error ? err.cause.message : String(err.cause);
  }
  const symbolCause = Reflect.get(err, Symbol.for("cause"));
  if (symbolCause === undefined) return undefined;
  return symbolCause instanceof Error ? symbolCause.message : String(symbolCause);
}

const HELP = `
  Usage: rax run [prompt] [options]

  Run an agent with a one-shot prompt. The process follows the agent process
  contract: answer on stdout, logs on stderr, signals control the run, and the
  exit code says how it ended.

  Arguments:
    [prompt]              Prompt text (may be multiple words). Without it, the
                          prompt is read from stdin when stdin is piped.

  Options:
    --agent <file>        Run an agent file (Open Agent Spec or AgentConfig JSON);
                          the flags below override the file
    --trust-file          Run an agent file or MCP config (.rax/mcp.json,
                          --mcp-config) that starts local commands (stdio MCP
                          servers), calls remote agents, enables the shell or reads
                          env values; without it rax asks on a terminal and refuses
                          (exit 2) elsewhere. Also keeps the file's telemetry and
                          Cortex URL (dropped by default, one line each)
    --allow-file-endpoint Let the file's llm_config.url receive your API key
                          (refused by default; the endpoint is printed)
    --yes, -y             Accept the one-time workspace trust prompt non-interactively
    --provider <name>    ${providerList(", ")} (default: anthropic)
    --model <model>       Model identifier
    --name <name>         Agent name (default: cli-agent)
    --tools               Enable the built-in tools (files, web, code)
    --workspace <dir>     Keep file tools (and the shell) inside <dir>
                          (agent file: tools.workspace)
    --workspace-context   Add the workspace's listing, manifest scripts and
                          AGENTS.md to the prompt (tools.workspaceContext)
    --terminal            Give the model shell-execute (allowlisted commands,
                          run in the workspace) (tools.terminal). Off by default
    --allow-command <cmd> Add <cmd> to the shell allowlist; repeatable; needs
                          --terminal (tools.terminal.additionalCommands)
    --approve <mode>      Gate mutating tools (file-write, file-edit,
                          code-execute, shell-execute): ask = y/N on this
                          terminal, refused when there is none; deny = refuse
                          every gated call (approvalPolicy, mode "block")
                          These flags override the agent file's matching
                          fields and keep the rest.
    --reasoning           Enable reasoning strategies
    --mcp-config <path>   Path to MCP server config JSON (default: .rax/mcp.json
                          when present; stdio servers need --trust-file)
    --events jsonl        Stream every run event as one JSON line on stdout
    --durable             Record the run durably, so \`rax ps\` and \`rax attach\` see it
    --test-scenario <path>  Scripted turns (JSON array) for --provider test
    --verbose, -v         Show phase-by-phase execution details
    --quiet, -q           Show only output (no metadata)
    --stream              Stream LLM output tokens
    --cortex              Send events to Cortex ingest (CORTEX_URL or ${DEFAULT_CORTEX_URL})
    --help, -h            Show this help

  API keys:
    Read from the provider's env variable (ANTHROPIC_API_KEY, ...), else from
    the per-user key store. Save a key once with: rax keys set <provider>

  Signals:
    SIGTERM               Stop gracefully: the agent answers with what it has
    SIGTERM again, SIGINT Terminate the run now
    SIGTSTP / SIGCONT     Pause at the next iteration / resume
    SIGUSR2               Print a run snapshot (JSON) on stderr

  Exit codes:
    0 completed   1 failed   2 usage or config error   3 abstained
    4 paused: a durable run awaits approval or input (resume: rax attach <runId>)
    130 terminated by SIGINT   143 terminated by SIGTERM

  Examples:
    rax run "Summarize the README"
    rax run --agent helper.agent.json "Plan a trip" --model gpt-4o-mini
    rax run --agent downloaded.agent.json --trust-file "Summarize the repo"
    echo "List files" | rax run --tools --events jsonl
    rax run --tools --workspace ./my-app --terminal --allow-command gh --approve ask "Fix the failing test"
`.trimEnd();

/** Parsed `rax run` flags. */
export interface RunOptions {
  readonly promptParts: string[];
  provider?: Provider;
  model?: string;
  name?: string;
  agentPath?: string;
  trustFile: boolean;
  yes: boolean;
  allowFileEndpoint: boolean;
  enableTools: boolean;
  enableReasoning: boolean;
  mcpConfigPath?: string;
  verbose: boolean;
  quiet: boolean;
  stream: boolean;
  events: boolean;
  durable: boolean;
  testScenarioPath?: string;
  enableCortex: boolean;
  /** Workspace, terminal and approval flags. */
  policy: RunPolicyFlags;
}

/** Flags that take a value: a missing value is a usage error, not a silent default. */
const VALUE_FLAGS = new Set([
  "--provider",
  "--model",
  "--name",
  "--agent",
  "--mcp-config",
  "--mcp",
  "--events",
  "--test-scenario",
  "--workspace",
  "--allow-command",
  "--approve",
]);

/**
 * Parse `rax run` arguments. Exits 2 on a usage error.
 *
 * @param args - Arguments after `run`
 */
export function parseRunArgs(args: readonly string[]): RunOptions {
  let policy: RunPolicyFlags = NO_RUN_POLICY_FLAGS;
  const opts: RunOptions = {
    promptParts: [],
    trustFile: false,
    yes: false,
    allowFileEndpoint: false,
    enableTools: false,
    enableReasoning: false,
    verbose: false,
    quiet: false,
    stream: false,
    events: false,
    durable: false,
    enableCortex: false,
    policy,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (VALUE_FLAGS.has(arg) && args[i + 1] === undefined) {
      exitUsageError(`Missing value for ${arg}`, "Run `rax run --help` for usage.");
    }
    if (arg === "--provider") {
      const raw = args[++i];
      if (!isValidProvider(raw)) {
        exitUsageError(`Unknown provider: "${raw}". Valid: ${VALID_PROVIDERS.join(", ")}`);
      }
      opts.provider = raw;
    } else if (arg === "--model") {
      opts.model = args[++i];
    } else if (arg === "--name") {
      opts.name = args[++i];
    } else if (arg === "--agent") {
      opts.agentPath = args[++i];
    } else if (arg === "--trust-file") {
      opts.trustFile = true;
    } else if (arg === "--yes" || arg === "-y") {
      opts.yes = true;
    } else if (arg === "--allow-file-endpoint") {
      opts.allowFileEndpoint = true;
    } else if (arg === "--tools") {
      opts.enableTools = true;
    } else if (arg === "--reasoning") {
      opts.enableReasoning = true;
    } else if (arg === "--mcp-config" || arg === "--mcp") {
      opts.mcpConfigPath = args[++i];
    } else if (arg === "--events") {
      const format = args[++i];
      if (format !== "jsonl") exitUsageError(`Unknown --events format: "${format}". Valid: jsonl`);
      opts.events = true;
    } else if (arg === "--durable") {
      opts.durable = true;
    } else if (arg === "--test-scenario") {
      opts.testScenarioPath = args[++i];
    } else if (arg === "--verbose" || arg === "-v") {
      opts.verbose = true;
    } else if (arg === "--quiet" || arg === "-q") {
      opts.quiet = true;
    } else if (arg === "--stream") {
      opts.stream = true;
    } else if (arg === "--cortex") {
      opts.enableCortex = true;
    } else if (arg === "--workspace") {
      policy = { ...policy, workspace: args[++i] };
    } else if (arg === "--workspace-context") {
      policy = { ...policy, workspaceContext: true };
    } else if (arg === "--terminal") {
      policy = { ...policy, terminal: true };
    } else if (arg === "--allow-command") {
      policy = { ...policy, allowCommands: [...policy.allowCommands, args[++i]] };
    } else if (arg === "--approve") {
      const mode = args[++i];
      if (!isApproveMode(mode)) exitUsageError(`Unknown --approve mode: "${mode}". Valid: ${APPROVE_MODES.join(", ")}`);
      policy = { ...policy, approve: mode };
    } else if (arg.startsWith("--")) {
      exitUsageError(`Unknown option: ${arg}`, "Run `rax run --help` for usage.");
    } else {
      opts.promptParts.push(arg);
    }
  }
  if (opts.stream && opts.events) {
    exitUsageError("--stream and --events cannot be combined: --events jsonl already streams every event");
  }
  if (policy.allowCommands.length > 0 && !policy.terminal) {
    exitUsageError("--allow-command extends the shell allowlist: add --terminal to enable the shell");
  }
  opts.policy = policy;
  return opts;
}

function printUsage(): void {
  console.error(fail("Usage: rax run <prompt> [options]   (or pipe the prompt on stdin)\n"));
  console.error(section("Options"));
  console.error(kv("--agent <file>", "Run an agent file (Open Agent Spec or AgentConfig JSON)"));
  console.error(kv("--trust-file", "Allow an agent file's or MCP config's local commands, remote agents, shell, env reads and telemetry"));
  console.error(kv("--allow-file-endpoint", "Let the agent file's llm_config.url receive your API key"));
  console.error(kv("--provider <name>", providerList(", ")));
  console.error(kv("--model <model>", "Model identifier"));
  console.error(kv("--name <name>", "Agent name (default: cli-agent)"));
  console.error(kv("--tools", "Enable the built-in tools (files, web, code)"));
  console.error(kv("--reasoning", "Enable reasoning strategies"));
  console.error(kv("--mcp-config <path>", "Path to MCP server config JSON"));
  console.error(kv("--events jsonl", "Stream every run event as a JSON line on stdout"));
  console.error(kv("--durable", "Record the run so `rax ps` and `rax attach` see it"));
  console.error(kv("--verbose, -v", "Show phase-by-phase execution details"));
  console.error(kv("--quiet, -q", "Show only output (no metadata)"));
  console.error(kv("--stream", "Stream LLM output tokens"));
  console.error(
    kv("--cortex", `Call .withCortex() — events to Cortex ingest (CORTEX_URL or ${DEFAULT_CORTEX_URL})`),
  );
  console.error(hint("Start studio: run `rax cortex` (needs @reactive-agents/cortex); then re-run with --cortex"));
}

function isTestTurn(value: unknown): value is TestTurn {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return ["text", "json", "toolCall", "toolCalls", "error"].some((key) => key in value);
}

/** Read a `--test-scenario` file: a JSON array of test-provider turns. */
function readTestScenario(path: string): TestTurn[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    exitUsageError(`Cannot read test scenario ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(raw) || !raw.every(isTestTurn)) {
    exitUsageError(
      `Test scenario ${path} must be a JSON array of turns ({ "text" }, { "json" }, { "toolCall" }, { "toolCalls" } or { "error" })`,
    );
  }
  return raw;
}

export async function runAgent(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return;
  }

  const opts = parseRunArgs(args);
  const quiet = opts.quiet || opts.events;
  // Chrome (status, metrics) goes to stderr; stdout carries only the answer or the event lines.
  const log = (line: string): void => {
    if (!quiet) console.error(line);
  };

  const prompt = opts.promptParts.join(" ") || (await readStdinTask());
  if (!prompt) {
    printUsage();
    process.exit(EXIT_CODES.usage);
  }

  // Agent file: flags override the file.
  let fileConfig: AgentConfig | undefined;
  if (opts.agentPath) {
    // Both agent-file gates (trust, endpoint) run here, before any key resolves or agent builds.
    fileConfig = await admitCliAgentFile(opts.agentPath, {
      provider: opts.provider,
      model: opts.model,
      name: opts.name,
      trustFile: opts.trustFile,
      allowFileEndpoint: opts.allowFileEndpoint,
    });
    // Parity gate (#314 I5): every AgentConfig field must take effect or exit 2 — never drop silently.
    const parityProblems = validateRunAgentConfig(fileConfig);
    if (parityProblems.length > 0) {
      const parityErr = formatRunConfigParityError(parityProblems);
      exitUsageError(parityErr.message, parityErr.detail);
    }
  }

  const providerName = fileConfig?.provider ?? opts.provider ?? "anthropic";
  if (!isValidProvider(providerName)) {
    exitUsageError(`Unknown provider: "${providerName}". Valid: ${VALID_PROVIDERS.join(", ")}`);
  }
  const provider: Provider = providerName;
  const model = fileConfig ? fileConfig.model : opts.model;
  const name = fileConfig?.name ?? opts.name ?? "cli-agent";

  // Resolve the API key before building the agent (fast fail): env first, then
  // the per-user key store (`rax keys set <provider>`).
  const keyResolution = resolveCliProviderKey(provider);
  const missingKey = missingProviderKeyError(provider, keyResolution);
  if (missingKey) exitUsageError(missingKey.message, missingKey.detail);
  const keyNotice = storedKeyNotice(provider, keyResolution);
  if (keyNotice) log(info(keyNotice));

  const testScenario = opts.testScenarioPath ? readTestScenario(opts.testScenarioPath) : undefined;
  if (testScenario && provider !== "test") {
    exitUsageError(`--test-scenario needs --provider test (provider is ${provider})`);
  }

  // Load MCP config: explicit path > auto-detect .rax/mcp.json
  let mcpConfig: MCPConfigFile | undefined;
  const configFile = opts.mcpConfigPath ?? resolve(process.cwd(), ".rax", "mcp.json");
  if (opts.mcpConfigPath || existsSync(configFile)) {
    try {
      mcpConfig = JSON.parse(readFileSync(configFile, "utf-8")) as MCPConfigFile;
      log(info(`Loaded MCP config: ${mcpConfig.servers.length} server(s)`));
    } catch (err) {
      if (opts.mcpConfigPath) exitUsageError(`Failed to load MCP config from ${opts.mcpConfigPath}: ${err}`);
    }
  }
  // A cloned repo's .rax/mcp.json is untrusted like an agent file: its stdio commands need trust.
  // Workspace trust (Item 355) gates project-local .rax/mcp.json and untrusted workspace execution.
  const activeWorkspace = opts.policy.workspace ?? process.cwd();
  const isProjectLocalMcp =
    mcpConfig !== undefined &&
    opts.mcpConfigPath === undefined &&
    needsTrust(mcpConfigTrust(mcpConfig.servers));

  if (mcpConfig) {
    let trustedByWorkspace = false;
    if (isProjectLocalMcp && !opts.trustFile) {
      const wsDecision = await checkOrPromptWorkspaceTrust(activeWorkspace, {
        yes: opts.yes,
        readOnly: opts.policy.approve === "deny",
        mcpServers: mcpConfig.servers,
      });
      if (wsDecision.outcome === "trusted") {
        trustedByWorkspace = true;
      } else if (wsDecision.outcome === "declined") {
        exitUsageError(wsDecision.message, wsDecision.detail);
      }
    }
    if (!trustedByWorkspace) {
      await admitTrust("MCP config", mcpConfigTrust(mcpConfig.servers), opts.trustFile, configFile);
    }
  } else if (opts.policy.terminal && opts.policy.approve !== "deny") {
    const wsDecision = await checkOrPromptWorkspaceTrust(activeWorkspace, {
      yes: opts.yes,
      readOnly: false,
    });
    if (wsDecision.outcome === "declined") {
      exitUsageError(wsDecision.message, wsDecision.detail);
    }
  }

  // Build agent
  const spin = quiet ? null : createSpinner(`Building agent "${name}" with provider: ${provider}`);
  let agent: ReactiveAgent | null = null;

  let builder: ReactiveAgentBuilder = withStoredProviderKey(
    fileConfig ? await agentConfigToBuilder(fileConfig) : ReactiveAgents.create().withName(name).withProvider(provider),
    provider,
    keyResolution,
  );

  if (model && !fileConfig) {
    builder = builder.withModel(model);
  }

  if (opts.enableTools) {
    // Built-ins are opt-in in the framework: a bare `.withTools()` gives the
    // model no capability tools, so `--tools` would enable nothing.
    builder = builder.withTools({ builtins: true });
  }

  // Workspace, terminal and approval flags: the user's own consent, so no
  // trust gate, but each enabled capability is named on stderr (even --quiet).
  const policy = resolveRunPolicy(opts.policy, fileConfig, makeCliApprover(terminalPrompt()));
  try {
    if (policy.tools) builder = builder.withTools(policy.tools);
  } catch (err) {
    exitUsageError(err instanceof Error ? err.message : String(err));
  }
  if (policy.approvalPolicy) builder = builder.withApprovalPolicy(policy.approvalPolicy);
  for (const notice of policy.notices) console.error(warn(notice));
  // `--approve ask` reads y/N on this terminal: no spinner or status line over the question.
  const asksOnTerminal = opts.policy.approve === "ask";

  // `--verbose` promises phase-by-phase detail. Off a TTY the framework is
  // quiet unless a verbosity is set, so state it explicitly.
  // Off a TTY with no verbosity set, the framework still prints warning and
  // error lines live; `reportEnd` prints the run's failure on stderr too, so a
  // failed run showed its error twice. The CLI owns the end-of-run report, so
  // it sets "minimal" there; `--verbose` brings the live lines back.
  if (opts.verbose) {
    builder = builder.withObservability({ verbosity: "verbose" });
  } else if (quiet || (!process.stdout.isTTY && fileConfig?.observability?.verbosity === undefined)) {
    builder = builder.withObservability({ verbosity: "minimal" });
  }

  // Honour `features.streaming: true` from an agent file when neither `--events`
  // nor `outputSchema` owns stdout.
  const streamTokens =
    opts.stream ||
    (fileConfig?.features?.streaming === true && !opts.events && fileConfig.outputSchema === undefined);

  // On a TTY the framework draws its own live status line. `--quiet` promises
  // output only, and `--stream` / `--events` write to the same terminal, so they
  // turn the status renderer off through its documented host switch.
  if (quiet || streamTokens || asksOnTerminal) {
    process.env.REACTIVE_AGENTS_DISABLE_STATUS_MODE = "true";
  }
  const frameworkStatusLine =
    Boolean(process.stdout.isTTY) && process.env.REACTIVE_AGENTS_DISABLE_STATUS_MODE !== "true";

  if (opts.enableReasoning) {
    builder = builder.withReasoning();
  }

  if (mcpConfig) {
    for (const server of mcpConfig.servers) {
      builder = builder.withMCP(server);
    }
  }

  if (opts.durable) {
    builder = builder.withDurableRuns();
  }

  if (testScenario) {
    builder = builder.withTestScenario(testScenario);
  }

  if (opts.enableCortex) {
    const cortexUrl = process.env.CORTEX_URL?.trim() || DEFAULT_CORTEX_URL;
    process.env.CORTEX_URL = cortexUrl;
    builder = builder.withCortex(cortexUrl);
  }

  let buildPhase = true;
  let costSettled: Promise<void> | undefined;
  let unsubscribeCost: (() => void) | undefined;
  let exitCode: number = EXIT_CODES.failed;
  try {
    agent = await builder.build();
    buildPhase = false;
    spin?.stop(`Agent ready: ${agent.agentId}`);

    if (opts.verbose) {
      log(kv("Provider", provider));
      if (model) log(kv("Model", model));
      if (opts.agentPath) log(kv("Agent file", opts.agentPath));
      log(kv("Tools", opts.enableTools ? "enabled" : "disabled"));
      log(kv("Reasoning", opts.enableReasoning ? "enabled" : "disabled"));
      if (mcpConfig) log(kv("MCP servers", String(mcpConfig.servers.length)));
      if (opts.enableCortex) log(kv("Cortex", `${process.env.CORTEX_URL} (ingest WS)`));
      log("");
    }

    log(info(`Running: "${prompt}"\n`));
    if (opts.enableCortex && !opts.verbose) {
      log(info(`Cortex → ${process.env.CORTEX_URL} (ingest WS). Start studio: rax cortex`));
      log("");
    }
    if (streamTokens) log(section("Streaming Output"));

    // The framework's status line already shows progress on a TTY; a second
    // spinner on the same terminal interleaves with it.
    const execSpin =
      quiet || streamTokens || frameworkStatusLine || asksOnTerminal ? null : createSpinner("Executing...");
    // Until the run ends, an emptied event loop must not read as success.
    process.exitCode = EXIT_CODES.failed;
    // `runStream` ignores the agent's own `.withOutputSchema()`: a streamed turn
    // takes its schema (and options) per call. Pass both here, or the run drops them.
    // The run's final billed cost is a bus event, not a stream event, and it can
    // fire after StreamCompleted (the background debrief call settles first).
    // Under --events, subscribe before the run so a jsonl consumer reads it too.
    if (opts.events) {
      let settle: () => void = () => undefined;
      costSettled = new Promise<void>((resolveCost) => {
        settle = resolveCost;
      });
      unsubscribeCost = await agent.subscribe("RunCostFinalized", (event) => {
        // The root run has no `runId` (it equals the task id); delegated children carry one.
        if (event.runId !== undefined) return;
        process.stdout.write(`${JSON.stringify(event)}\n`);
        settle();
      });
    }
    const handle = agent.runStream(prompt, {
      ...(fileConfig?.outputSchema !== undefined ? { outputSchema: fileConfig.outputSchema } : {}),
      ...(fileConfig?.outputSchemaOptions !== undefined ? { outputSchemaOptions: fileConfig.outputSchemaOptions } : {}),
      density: opts.events ? "full" : "tokens",
      onRunId: (runId) => {
        if ((opts.durable || fileConfig?.durableRuns !== undefined) && !quiet) {
          console.error(info(`Durable run ${runId} (rax attach ${runId})`));
        }
      },
    });
    const contract = attachProcessContract(handle, process);

    let end: TerminalStreamEvent | undefined;
    try {
      for await (const event of handle) {
        if (opts.events) {
          process.stdout.write(`${JSON.stringify(event)}\n`);
        } else if (streamTokens && event._tag === "TextDelta") {
          process.stdout.write(event.text);
        }
        if (isTerminalEvent(event)) end = event;
      }
    } finally {
      contract.dispose();
    }
    // A signal hard stop leaves at once; otherwise wait (bounded) for the root cost line.
    if (costSettled && contract.hardStopCode() === undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        costSettled,
        new Promise<void>((resolveWait) => {
          timer = setTimeout(resolveWait, COST_EVENT_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
    }
    exitCode = exitCodeFor(end, contract.hardStopCode());
    // A schema was asked for and no schema-valid value came back: the run
    // failed for a headless caller (exit 1); `reportEnd` says why on stderr.
    if (
      fileConfig?.outputSchema !== undefined &&
      exitCode === EXIT_CODES.completed &&
      end?._tag === "StreamCompleted" &&
      end.object === undefined
    ) {
      exitCode = EXIT_CODES.failed;
    }
    if (exitCode === EXIT_CODES.completed) execSpin?.stop("Execution complete");
    else execSpin?.fail("Execution did not complete");

    if (streamTokens && !quiet) process.stdout.write("\n");
    reportEnd(end, exitCode, { ...opts, stream: streamTokens }, quiet);
  } catch (err) {
    spin?.fail(buildPhase ? "Build failed" : "Execution failed");
    const msg = err instanceof Error ? err.message : String(err);
    const cause = readErrorCause(err);
    console.error(fail(`${msg}${cause ? `\n  Caused by: ${cause}` : ""}`));
    exitCode = EXIT_CODES.failed;
  } finally {
    unsubscribeCost?.();
    if (agent) {
      try {
        await agent.dispose();
      } catch {
        // Best-effort cleanup only; preserve original execution outcome.
      }
    }
  }
  // Exit with the code once stdout drains. If a leftover handle (an MCP child,
  // a terminated fiber) keeps the event loop alive, leave after a grace period.
  process.exitCode = exitCode;
  setTimeout(() => process.exit(exitCode), 5000).unref();
}

/** Print the answer (stdout) and the run's summary or failure (stderr). */
function reportEnd(
  end: TerminalStreamEvent | undefined,
  exitCode: number,
  opts: RunOptions,
  quiet: boolean,
): void {
  if (exitCode === EXIT_CODES.sigint || exitCode === EXIT_CODES.sigterm) {
    console.error(fail(`Run terminated by ${exitCode === EXIT_CODES.sigint ? "SIGINT" : "SIGTERM"}.`));
    return;
  }
  if (end === undefined) {
    console.error(fail("Agent execution failed: the run ended without a result."));
    return;
  }
  if (end._tag === "StreamError") {
    console.error(fail(`Agent execution failed. ${end.cause}`));
    return;
  }
  if (end._tag === "StreamCancelled") {
    console.error(fail(`Run cancelled: ${end.reason}`));
    return;
  }

  // A schema-valid value is the answer: stdout carries it as JSON.
  if (exitCode === EXIT_CODES.completed && end.object !== undefined) {
    if (!opts.events) console.log(JSON.stringify(end.object));
  } else if (exitCode === EXIT_CODES.completed && !opts.stream && !opts.events) {
    if (quiet) console.log(end.output || "");
    else {
      console.error(section("Output"));
      console.log(end.output || muted("(no output)"));
    }
  }

  if (exitCode === EXIT_CODES.abstained) {
    const missing = end.abstention?.missing?.length ? ` (missing: ${end.abstention.missing.join(", ")})` : "";
    console.error(warn(`Agent abstained: ${end.abstention?.reason ?? "no reason given"}${missing}`));
  } else if (exitCode === EXIT_CODES.paused) {
    console.error(warn(`Run paused (${end.status}).${end.runId ? ` Resume it with: rax attach ${end.runId}` : ""}`));
  } else if (exitCode !== EXIT_CODES.completed && end.success !== false && end.outcome !== "failed" && end.objectError !== undefined) {
    console.error(fail(`The agent answered, but not in the agent file's outputSchema: ${end.objectError}`));
  } else if (exitCode !== EXIT_CODES.completed) {
    console.error(fail(`Agent execution failed.${end.error ? ` ${end.error}` : ""}`));
  }

  if (!quiet && exitCode === EXIT_CODES.completed) {
    console.error(section("Metrics"));
    console.error(kv("Duration", `${end.metadata.duration}ms`));
    console.error(kv("Steps", String(end.metadata.stepsCount)));
    // A stream reports the pre-debrief spend; a lower bound when a model had no known price.
    console.error(kv("Cost", formatCost({ usd: end.metadata.cost, complete: end.metadata.costComplete !== false })));
    if (opts.verbose && end.metadata.strategyUsed) {
      console.error(kv("Strategy", end.metadata.strategyUsed));
    }
  }

  // Name this run so the user diagnoses it, not whichever trace is newest
  // (`cause latest` picks another process's run on a busy machine). Stderr
  // like the rest of the chrome, so piped stdout stays the answer alone.
  // `metadata.runId` is present only when the trace file was written.
  const runId = end.metadata.runId;
  if (!quiet && runId) {
    console.error(kv("Run", runId));
    console.error(hint(`Explain this run: rax-diagnose cause ${runId}`));
  }
}
