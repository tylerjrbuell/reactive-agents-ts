// Must stay the first import: it runs before any framework package loads
// (Node version floor, quiet node:sqlite notice). tsup keeps it external.
import "./node-preflight.js";
import { psCommand } from "./commands/ps.js";
import { attachCommand } from "./commands/attach.js";
import { runTrigger } from "./commands/trigger.js";
import { runReflex, runAutonomicAlias, runBotUnified } from "./commands/reflex.js";
import { splitRouteFlags } from "./commands/cortex-route.js";
import { runAgentContext } from "./commands/agent-context.js";
import { runInit, DEFAULT_TEMPLATE } from "./commands/init.js";
import { runCreateAgent } from "./commands/create-agent.js";
import { runDev } from "./commands/dev.js";
import { runEval } from "./commands/eval.js";
import { runPlayground } from "./commands/playground.js";
import { runInspect } from "./commands/inspect.js";
import { runBench } from "./commands/bench.js";
import { runCortexCli } from "./commands/cortex.js";
import { runDemo } from "./commands/demo.js";
import { runExamples } from "./commands/examples.js";
import { runAgent } from "./commands/run.js";
import { runServe } from "./commands/serve.js";
import { runDiscover } from "./commands/discover.js";
import { runDeploy } from "./commands/deploy/index.js";
import { runTrace } from "./commands/trace.js";
import { runSkills } from "./commands/skills.js";
import { runDiagnose, DIAGNOSE_SUBCOMMANDS } from "./commands/diagnose.js";
import { runMcp } from "./commands/mcp.js";
import { runKeys } from "./commands/keys.js";
import { runPolicy } from "./commands/policy.js";
import { runTrust } from "./commands/trust.js";
import { listTemplates } from "create-reactive-agent";
import { printBanner, printVersion, VERSION } from "./banner.js";
import { fail, info } from "./ui.js";
import { isEntrypoint } from "./runtime.js";

/**
 * Top-level `rax --help` text. Quick start comes first and lists only commands
 * that work from an npm install with no API key; the repo-checkout-only
 * commands (`bench`, `examples`) are left out, since they fail from an npm
 * install (pinned by tests/first-run-help.test.ts).
 */
export const HELP = `
  Usage: rax <command> [options]

  Quick start:
    rax demo                                          See an agent run (no API key needed)
    rax init my-agent                                 Scaffold a project
    rax run "Say hello" --provider test               Run an agent on the keyless test provider

  Commands:
    init <name> [--template <t>] [--provider <p>]     Scaffold a new project (default template: ${DEFAULT_TEMPLATE})
                                                      templates: ${listTemplates().map((t) => t.name).join(", ")}
    create agent <name> [--recipe basic|...]          Generate an agent file
    run <prompt> [--agent <file>] [options]           Run an agent as a process (signals, exit codes; see rax run --help)
    cortex [--port <n>] [--no-open] [--help]          Cortex companion studio (requires @reactive-agents/cortex)
    serve [--agent <file>] [--protocol a2a|mcp]       Serve an agent over A2A or MCP (http|stdio)
    discover <url>                                    Fetch and display remote agent card
    dev [--entry <path>] [--no-watch]                 Run agent entrypoint in dev mode
    eval run --suite <path> [--provider <name>]       Run evaluation suite
    eval gate --baseline <a> --candidate <b>          Run lift/regression gate (BYO runs, suite, or report)
    playground [--provider ...] [--stream] [--memory] [--memory-tier 1|2]
                                                      Launch interactive agent REPL
    inspect <agent-id> [--logs-tail <n>]              Inspect local deployment signals/logs
    demo                                              Run a zero-config demo (no API key needed)
    deploy up [--target local|fly|railway|render|cloudrun|digitalocean] [--mode daemon|sdk] [--dry-run]
                                                      Build + deploy agent container
    deploy down [--target ...]                        Stop deployment (auto-detects target)
    deploy status [--target ...]                      Show deployment status (auto-detects target)
    deploy logs [-f] [--target ...]                   Tail deployment logs (auto-detects target)
    deploy init                                       Scaffold deployment files only (legacy alias)
    trace inspect <path>                              Parse and display a JSONL trace file
    trace compare <a> <b>                             Compare two trace files side-by-side
    diagnose <sub> [...]                              Forensic CLI for recorded traces
                                                      ${DIAGNOSE_SUBCOMMANDS.join(" | ")}
                                                      (run \`rax diagnose --help\` for details)
    skills export --agent <id> [--name <s>] [--out <file|dir>]
                                                      Export skills as SKILL.md
    skills import <file> --agent <id> [--rebind <id>] [--regenerate-id]
                                                      Import from SKILL.md
    skills list --agent <id>                          List skills for an agent
    mcp login <name|--url <endpoint>> [options]       OAuth login to a remote MCP server
    mcp logout <name|--url <endpoint>>                Delete (and revoke) stored MCP credentials
    mcp status                                        List stored MCP OAuth credentials
                                                      (run \`rax mcp --help\` for details)
    keys set <provider>                               Save a provider API key (stdin or hidden prompt)
    keys list | keys remove <provider>                Show saved keys (masked) / delete one
    policy check <tool> [--args <json>] [--posture <p>] [--workspace <path>] [--json]
                                                      Dry-run a tool call through the 7-step policy lattice
    trust <list|add|revoke|suggest> [options]         Manage scoped TrustGrants and suggest safe rules
    ps [--db <path>] [--all]                          List durable runs (process model)
    attach <runId> [--db <path>]                      Poll a durable run's status until terminal
    trigger simulate [--rule <id>] [--rule-config <path>] [--since <w>] [--db <path>] [--json]
                                                      Dry-run trigger simulation over RunStore history
    reflex <trigger-options|create|list|runs> [--local] [--url <u>] [options]
                                                      Manage stimulus rules and inspect evaluations/waits (list uses Cortex when live)
    autonomic ...                                     Deprecated alias of reflex
    agent-context [--command <name>] [--json]         Machine-readable CLI schema summary for chat/autonomic sessions
    bot create <id> [options] [--propose] [--json]    Scaffold & validate a BotHome manifest (or open a DecisionGate)
    bot list [--dir <dir>] [--json]                   List and validate BotHome manifests
    bot item <add|set|done> [options]                 Manage WorkItems with expectedVersion optimistic concurrency
    bot inbox [--agent <id>] [--status <s>] [--gate-status <s>] [--outcome <o>] [--limit <n>] [--db <path>] [--json]
                                                      List work items, decision gates, and recent stimuli
    bot show <workItemId> [--db <path>] [--json]      Show a work item with transitions, gates, and stimuli
    bot answer <gateId> [--decision approved|denied] [--answer <t>] [--note <t>] [--by <a>] [--db <path>] [--json]
                                                      Answer or decide a pending decision gate
    bot validate <manifest-path> [--json]             Validate and compile a BotHome manifest JSON file
    help                                              Show this help
    version                                           Show version
`.trimEnd();

export function main(argv: string[] = process.argv.slice(2)) {
  const command = argv[0];
  const runAsync = (task: Promise<void>) => {
    void task.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(fail(message));
      process.exit(1);
    });
  };

  switch (command) {
    case "init":
      runInit(argv.slice(1));
      break;

    case "create": {
      const subcommand = argv[1];
      if (subcommand === "agent") {
        runAsync(runCreateAgent(argv.slice(2)));
      } else {
        console.error(fail(`Unknown create subcommand: ${subcommand}`));
        console.error(info("Usage: rax create agent <name>"));
        process.exit(1);
      }
      break;
    }

    case "run":
      runAsync(runAgent(argv.slice(1)));
      break;

    case "serve":
      runAsync(runServe(argv.slice(1)));
      break;

    case "discover":
      runDiscover(argv.slice(1));
      break;

    case "deploy":
      runDeploy(argv.slice(1));
      break;

    case "dev":
      runDev(argv.slice(1));
      break;

    case "eval":
      runAsync(runEval(argv.slice(1)));
      break;

    case "playground":
      runAsync(runPlayground(argv.slice(1)));
      break;

    case "inspect":
      runInspect(argv.slice(1));
      break;

    case "bench":
      runAsync(runBench(argv.slice(1)));
      break;

    case "cortex":
      runAsync(runCortexCli(argv.slice(1)));
      break;

    case "demo":
      runAsync(runDemo(argv.slice(1)));
      break;

    case "examples":
      runAsync(runExamples(argv.slice(1)));
      break;

    case "trace":
      runTrace(argv.slice(1));
      break;

    case "skills":
      runAsync(runSkills(argv.slice(1)));
      break;

    case "diagnose":
      runAsync(runDiagnose(argv.slice(1)));
      break;

    case "mcp":
      runAsync(runMcp(argv.slice(1)));
      break;

    case "keys":
      runAsync(
        runKeys(argv.slice(1)).then((code) => {
          if (code !== 0) process.exit(code);
        }),
      );
      break;

    case "policy":
      runAsync(
        runPolicy(argv.slice(1)).then((code) => {
          if (code !== 0) process.exit(code);
        }),
      );
      break;

    case "trust":
      runAsync(
        runTrust(argv.slice(1)).then((code) => {
          if (code !== 0) process.exit(code);
        }),
      );
      break;

    case "ps":
      runAsync(psCommand(argv.slice(1)));
      break;

    case "attach":
      runAsync(attachCommand(argv.slice(1)));
      break;

    case "trigger":
      runAsync(runTrigger(splitRouteFlags(argv.slice(1)).rest));
      break;

    case "bot":
      runAsync(runBotUnified(argv.slice(1)));
      break;

    case "reflex":
      runAsync(runReflex(argv.slice(1)));
      break;

    case "autonomic":
      runAsync(runAutonomicAlias(argv.slice(1)));
      break;

    case "agent-context":
      runAsync(runAgentContext(argv.slice(1)));
      break;

    case "version":
    case "--version":
    case "-v":
      printVersion();
      break;

    case "help":
    case "--help":
    case "-h":
    case undefined:
      printBanner();
      console.log(HELP);
      break;

    default:
      console.error(fail(`Unknown command: ${command}`));
      printBanner();
      console.log(HELP);
      process.exit(1);
  }
}

// Run if invoked directly (works on Node 22.5+, where import.meta.main is
// absent before 24.2, and through npm's node_modules/.bin symlink).
if (isEntrypoint(import.meta.url, import.meta.main)) {
  main();
}
