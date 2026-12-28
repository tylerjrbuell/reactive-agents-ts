// Must stay the first import: it runs before any framework package loads
// (Node version floor, quiet node:sqlite notice). tsup keeps it external.
import "./node-preflight.js";
import { listTemplates } from "create-reactive-agent";
import { DEFAULT_TEMPLATE } from "./commands/init-defaults.js";
import { DIAGNOSE_SUBCOMMANDS } from "./commands/diagnose-subcommands.js";
import { printBanner, printVersion } from "./banner.js";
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
  const runAsync = (task: Promise<unknown>) => {
    void task.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(fail(message));
      process.exit(1);
    });
  };

  switch (command) {
    case "init":
      runAsync(import("./commands/init.js").then(({ runInit }) => runInit(argv.slice(1))));
      break;

    case "create": {
      const subcommand = argv[1];
      if (subcommand === "agent") {
        runAsync(
          import("./commands/create-agent.js").then(({ runCreateAgent }) =>
            runCreateAgent(argv.slice(2)),
          ),
        );
      } else {
        console.error(fail(`Unknown create subcommand: ${subcommand}`));
        console.error(info("Usage: rax create agent <name>"));
        process.exit(1);
      }
      break;
    }

    case "run":
      runAsync(import("./commands/run.js").then(({ runAgent }) => runAgent(argv.slice(1))));
      break;

    case "serve":
      runAsync(import("./commands/serve.js").then(({ runServe }) => runServe(argv.slice(1))));
      break;

    case "discover":
      runAsync(
        import("./commands/discover.js").then(({ runDiscover }) => runDiscover(argv.slice(1))),
      );
      break;

    case "deploy":
      runAsync(
        import("./commands/deploy/index.js").then(({ runDeploy }) => runDeploy(argv.slice(1))),
      );
      break;

    case "dev":
      runAsync(import("./commands/dev.js").then(({ runDev }) => runDev(argv.slice(1))));
      break;

    case "eval":
      runAsync(import("./commands/eval.js").then(({ runEval }) => runEval(argv.slice(1))));
      break;

    case "playground":
      runAsync(
        import("./commands/playground.js").then(({ runPlayground }) => runPlayground(argv.slice(1))),
      );
      break;

    case "inspect":
      runAsync(
        import("./commands/inspect.js").then(({ runInspect }) => runInspect(argv.slice(1))),
      );
      break;

    case "bench":
      runAsync(import("./commands/bench.js").then(({ runBench }) => runBench(argv.slice(1))));
      break;

    case "cortex":
      runAsync(
        import("./commands/cortex.js").then(({ runCortexCli }) => runCortexCli(argv.slice(1))),
      );
      break;

    case "demo":
      runAsync(import("./commands/demo.js").then(({ runDemo }) => runDemo(argv.slice(1))));
      break;

    case "examples":
      runAsync(
        import("./commands/examples.js").then(({ runExamples }) => runExamples(argv.slice(1))),
      );
      break;

    case "trace":
      runAsync(import("./commands/trace.js").then(({ runTrace }) => runTrace(argv.slice(1))));
      break;

    case "skills":
      runAsync(import("./commands/skills.js").then(({ runSkills }) => runSkills(argv.slice(1))));
      break;

    case "diagnose":
      runAsync(
        import("./commands/diagnose.js").then(({ runDiagnose }) => runDiagnose(argv.slice(1))),
      );
      break;

    case "mcp":
      runAsync(import("./commands/mcp.js").then(({ runMcp }) => runMcp(argv.slice(1))));
      break;

    case "keys":
      runAsync(
        import("./commands/keys.js").then(({ runKeys }) =>
          runKeys(argv.slice(1)).then((code) => {
            if (code !== 0) process.exit(code);
          }),
        ),
      );
      break;

    case "policy":
      runAsync(
        import("./commands/policy.js").then(({ runPolicy }) =>
          runPolicy(argv.slice(1)).then((code) => {
            if (code !== 0) process.exit(code);
          }),
        ),
      );
      break;

    case "trust":
      runAsync(
        import("./commands/trust.js").then(({ runTrust }) =>
          runTrust(argv.slice(1)).then((code) => {
            if (code !== 0) process.exit(code);
          }),
        ),
      );
      break;

    case "ps":
      runAsync(import("./commands/ps.js").then(({ psCommand }) => psCommand(argv.slice(1))));
      break;

    case "attach":
      runAsync(
        import("./commands/attach.js").then(({ attachCommand }) => attachCommand(argv.slice(1))),
      );
      break;

    case "trigger":
      runAsync(
        Promise.all([
          import("./commands/trigger.js"),
          import("./commands/cortex-route.js"),
        ]).then(([{ runTrigger }, { splitRouteFlags }]) =>
          runTrigger(splitRouteFlags(argv.slice(1)).rest),
        ),
      );
      break;

    case "bot":
      runAsync(
        import("./commands/reflex.js").then(({ runBotUnified }) => runBotUnified(argv.slice(1))),
      );
      break;

    case "reflex":
      runAsync(import("./commands/reflex.js").then(({ runReflex }) => runReflex(argv.slice(1))));
      break;

    case "autonomic":
      runAsync(
        import("./commands/reflex.js").then(({ runAutonomicAlias }) =>
          runAutonomicAlias(argv.slice(1)),
        ),
      );
      break;

    case "agent-context":
      runAsync(
        import("./commands/agent-context.js").then(({ runAgentContext }) =>
          runAgentContext(argv.slice(1)),
        ),
      );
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
