#!/usr/bin/env node
// create-reactive-agent — scaffold a new Reactive Agents project.
//
// Usage:
//   npm create reactive-agent
//   npm create reactive-agent my-app
//   npm create reactive-agent my-app -- --template=minimal --provider=anthropic
//
// Flags:
//   --template=<minimal|with-tools|streaming|with-structured-output|with-approval-gates|with-memory|cloudflare-worker>
//   --provider=<anthropic|openai|google|groq|xai|ollama>
//   --pm=<bun|npm|pnpm|yarn>
//   --yes               Skip prompts, use defaults
//   --help, --version

import * as path from "node:path";
import { scaffold } from "./lib/scaffold.js";
import { ownPackageVersion } from "./lib/own-version.js";
import { validateProjectName } from "./lib/project-name.js";
import {
  detectProviderFromEnv,
  isProvider as isValidProvider,
  listProviders,
} from "./lib/provider-config.js";
import { listTemplates } from "./templates/index.js";
import { AGENTS_MD_HINT, DOCS_URL } from "./templates/agents-md.js";
import {
  promptSelect,
  promptText,
  logSuccess,
  logInfo,
  logHeader,
} from "./lib/prompts.js";
import type { PackageManager, Provider, TemplateName } from "./types.js";

// Read the real version from this package's own package.json (see
// lib/own-version.ts) - a hardcoded literal drifts from the lockstep release
// stamp and makes `--version` lie.
const VERSION: string = ownPackageVersion();

interface ParsedArgs {
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
}

const BOOL_FLAGS = new Set(["help", "h", "version", "v", "yes", "y"]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 0) {
        flags.set(token.slice(2, eq), token.slice(eq + 1));
      } else {
        const name = token.slice(2);
        const next = argv[i + 1];
        if (!BOOL_FLAGS.has(name) && next !== undefined && !next.startsWith("-")) {
          flags.set(name, next);
          i++;
        } else {
          flags.set(name, true);
        }
      }
    } else if (token.startsWith("-") && token.length > 1) {
      flags.set(token.slice(1), true);
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function getStr(flags: ReadonlyMap<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === "string" ? v : undefined;
}

function printHelp(): void {
  // Pad to the longest template name so the descriptions line up.
  const nameWidth = Math.max(...listTemplates().map((t) => t.name.length));
  console.log(`create-reactive-agent v${VERSION}

Scaffold a new Reactive Agents project.

Usage:
  npm create reactive-agent [dir]
  npm create reactive-agent [dir] -- [options]

Options:
  --template=<name>     One of the templates below (default: minimal)
  --provider=<name>     ${listProviders().join(" | ")}
                        (default: the provider whose API key is set, else ollama)
  --pm=<manager>        bun | npm | pnpm | yarn
  --yes                 Accept all defaults, skip prompts
  --version             Print version
  --help                Show this help

Templates:
${listTemplates()
  .map((t) => `  ${t.name.padEnd(nameWidth)}  ${t.description}`)
  .join("\n")}

Example:
  npm create reactive-agent my-agent -- --template=streaming --provider=anthropic
`);
}

function detectPackageManager(): PackageManager {
  const ua = process.env.npm_config_user_agent ?? "";
  if (ua.startsWith("bun")) return "bun";
  if (ua.startsWith("pnpm")) return "pnpm";
  if (ua.startsWith("yarn")) return "yarn";
  return "npm";
}

function isValidTemplate(s: string): s is TemplateName {
  return listTemplates().some((t) => t.name === s);
}

function isValidPM(s: string): s is PackageManager {
  return s === "bun" || s === "npm" || s === "pnpm" || s === "yarn";
}

const PACKAGE_MANAGERS: readonly PackageManager[] = ["bun", "npm", "pnpm", "yarn"];

/**
 * An explicit but unknown --template / --provider / --pm is a typo, not a
 * request for the default: scaffolding "minimal" for `--template=nope` and
 * exiting 0 hides the mistake. Same message shape as `rax init`.
 */
function invalidFlagError(flags: ReadonlyMap<string, string | boolean>): string | undefined {
  const checks: ReadonlyArray<readonly [string, (s: string) => boolean, readonly string[]]> = [
    ["template", isValidTemplate, listTemplates().map((t) => t.name)],
    ["provider", isValidProvider, listProviders()],
    ["pm", isValidPM, PACKAGE_MANAGERS],
  ];
  for (const [key, isValid, valid] of checks) {
    const value = getStr(flags, key);
    if (value !== undefined && !isValid(value)) {
      return `Invalid ${key}: ${value}. Valid options: ${valid.join(", ")}`;
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { positional, flags } = parseArgs(argv);

  if (flags.has("help") || flags.has("h")) {
    printHelp();
    return;
  }
  if (flags.has("version") || flags.has("v")) {
    console.log(VERSION);
    return;
  }

  const flagError = invalidFlagError(flags);
  if (flagError) {
    console.error(`Error: ${flagError}`);
    process.exit(1);
  }

  const skipPrompts = flags.has("yes") || flags.has("y") || !process.stdin.isTTY;

  const defaultName = "my-reactive-agent";
  const cliName = positional[0];

  const projectName = cliName ?? (skipPrompts
    ? defaultName
    : await promptText("Project name?", defaultName));

  // Before any prompt or write: `My Agent` or `apps/agent` would create a
  // directory whose generated package.json npm refuses to install.
  const nameError = validateProjectName(projectName);
  if (nameError) {
    console.error(`Error: ${nameError}`);
    process.exit(1);
  }

  const templateFlag = getStr(flags, "template");
  const template: TemplateName = templateFlag && isValidTemplate(templateFlag)
    ? templateFlag
    : skipPrompts
      ? "minimal"
      : await promptSelect<TemplateName>(
          "Which template?",
          [
            { value: "minimal", label: "minimal — single-file agent, no tools" },
            { value: "with-tools", label: "with-tools — agent with built-in tools" },
            { value: "streaming", label: "streaming — token-by-token streaming" },
            { value: "with-structured-output", label: "with-structured-output — typed result.object via a schema" },
            { value: "with-approval-gates", label: "with-approval-gates — human-in-the-loop tool approval" },
            { value: "with-memory", label: "with-memory — cross-session memory (SQLite)" },
            { value: "cloudflare-worker", label: "cloudflare-worker — deployable edge Worker (OpenAI)" },
          ],
          "minimal",
        );

  const providerFlag = getStr(flags, "provider");
  let provider: Provider;
  if (template === "cloudflare-worker") {
    // The edge runtime pins to OpenAI (fetch-based, workerd-safe). Other
    // providers are not verified on the edge, so skip the prompt entirely.
    provider = "openai";
    if (providerFlag && providerFlag !== "openai") {
      logInfo("cloudflare-worker pins the provider to OpenAI (edge-compatible).");
    }
  } else {
    // No --provider: a key already in the environment picks its provider,
    // else Ollama (local, no key), so a keyless first run is not defaulted
    // into a "Missing ANTHROPIC_API_KEY" error. Same rule as `rax init`.
    const defaultProvider = detectProviderFromEnv(process.env);
    provider = providerFlag && isValidProvider(providerFlag)
      ? providerFlag
      : skipPrompts
        ? defaultProvider
        : await promptSelect<Provider>(
            "Which LLM provider?",
            [
              { value: "anthropic", label: "Anthropic (Claude)" },
              { value: "openai", label: "OpenAI (GPT)" },
              { value: "google", label: "Google (Gemini)" },
              { value: "groq", label: "Groq (fast LPU inference)" },
              { value: "xai", label: "xAI (Grok)" },
              { value: "ollama", label: "Ollama (local, no key)" },
            ],
            defaultProvider,
          );
  }

  const pmFlag = getStr(flags, "pm");
  const packageManager: PackageManager = pmFlag && isValidPM(pmFlag)
    ? pmFlag
    : detectPackageManager();

  logHeader("Scaffolding project");
  logInfo(`Name:     ${projectName}`);
  logInfo(`Template: ${template}`);
  logInfo(`Provider: ${provider}`);
  logInfo(`PM:       ${packageManager}`);

  try {
    const result = await scaffold({
      dir: path.resolve(process.cwd(), projectName),
      projectName,
      template,
      provider,
      packageManager,
    });

    logSuccess(`Created ${result.files.length} files in ${result.dir}`);

    logHeader("Next steps");
    for (const step of result.nextSteps) {
      console.log(`  ${step}`);
    }
    console.log();
    logInfo(`Docs: ${DOCS_URL}`);
    logInfo(AGENTS_MD_HINT);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\nError: ${msg}`);
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`\nFatal: ${msg}`);
  process.exit(1);
});
