import { join } from "node:path";
import {
  AGENTS_MD_HINT,
  scaffold,
  isProvider,
  listProviders,
  listTemplates,
  validateProjectName,
  type PackageManager,
  type Provider,
  type ScaffoldResult,
  type TemplateName,
} from "create-reactive-agent";
import { banner, fail, info, kv, section, success } from "../ui.js";
import { detectPackageManager } from "../runtime.js";
import { isValidProvider } from "../providers.js";

/**
 * The engine's non-interactive default template (mirrors
 * `packages/create-reactive-agent/src/cli.ts`, which falls back to "minimal"
 * when it does not prompt). rax init stays non-interactive, so it adopts the
 * same default. No compat aliases for the old `standard`/`full` names: rax
 * init is pre-1.0 and a second name-mapping surface would re-fork the truth.
 */
export const DEFAULT_TEMPLATE: TemplateName = "minimal";

function validTemplateNames(): readonly string[] {
  return listTemplates().map((t) => t.name);
}

function isTemplateName(value: string): value is TemplateName {
  return validTemplateNames().includes(value);
}

function usage(): string {
  return (
    `Usage: rax init <project-name> [--template ${validTemplateNames().join("|")}] ` +
    `[--provider ${listProviders().join("|")}]`
  );
}

export interface InitRequest {
  readonly projectName: string;
  readonly template: TemplateName;
  /** Set by `--provider`; absent means "detect from the environment". */
  readonly provider?: Provider;
}

/** The flags of `rax init` that take a value, as `--flag value` or `--flag=value`. */
const VALUE_FLAGS = ["template", "provider"] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

/**
 * Resolve `--provider` to an engine `Provider`. The engine's list is the
 * truth for what a template can be written for; the framework's own name for
 * Gemini (`gemini`, what every other rax command takes) maps to the engine's
 * `google`. A provider rax can run but no template is written for (`test`,
 * `litellm`) is an error that says so.
 */
function parseProvider(value: string): Provider {
  const name = value === "gemini" ? "google" : value;
  if (isProvider(name)) return name;
  const reason = isValidProvider(value)
    ? ` (other rax commands accept "${value}", but no project template is written for it)`
    : "";
  throw new Error(
    `Invalid provider: ${value}. Valid options: ${listProviders().join(", ")}${reason}`,
  );
}

/**
 * Pure argument validation for `rax init` (house pattern from sibling
 * commands: exported parser that throws with a usage message; the command
 * wrapper turns throws into `fail()` + exit). Templates, providers and the
 * project-name rule all come from the engine (`listTemplates()`,
 * `listProviders()`, `validateProjectName()`): one source each.
 *
 * Flags may come before or after the name, as `--flag value` or
 * `--flag=value`. Any other token that starts with `-` is an unknown option,
 * never the name: `rax init --template minimal my-agent` used to create a
 * project directory called "--template".
 */
export function parseInitArgs(args: readonly string[]): InitRequest {
  const values = new Map<ValueFlag, string>();
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const flag = VALUE_FLAGS.find((f) => token === `--${f}` || token.startsWith(`--${f}=`));
    if (flag) {
      const value = token.includes("=") ? token.slice(`--${flag}=`.length) : args[++i];
      if (!value || value.startsWith("-")) {
        throw new Error(`--${flag} needs a value.\n${usage()}`);
      }
      values.set(flag, value);
    } else if (token.startsWith("-")) {
      throw new Error(`Unknown option: ${token}\n${usage()}`);
    } else {
      positional.push(token);
    }
  }

  const [name, extra] = positional;
  if (!name) throw new Error(usage());
  if (extra !== undefined) {
    throw new Error(`Unexpected argument: ${extra}. rax init takes one project name.\n${usage()}`);
  }
  const nameError = validateProjectName(name);
  if (nameError) throw new Error(nameError);

  const templateValue = values.get("template");
  if (templateValue !== undefined && !isTemplateName(templateValue)) {
    throw new Error(
      `Invalid template: ${templateValue}. Valid options: ${validTemplateNames().join(", ")}`,
    );
  }
  const providerValue = values.get("provider");

  return {
    projectName: name,
    template: templateValue ?? DEFAULT_TEMPLATE,
    ...(providerValue !== undefined ? { provider: parseProvider(providerValue) } : {}),
  };
}

/**
 * Detect the provider from environment variables, returning the ENGINE's
 * `Provider` names (note: Gemini maps to `"google"`; the engine renders the
 * framework runtime name itself). Kept in init.ts because the engine exposes
 * no env detector to reuse - (its CLI defaults to "anthropic" instead) - this
 * is the one detector, not a fork of a second one.
 */
export function detectProviderFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Provider {
  if (env.ANTHROPIC_API_KEY) return "anthropic";
  if (env.OPENAI_API_KEY) return "openai";
  if (env.GOOGLE_API_KEY || env.GEMINI_API_KEY) return "google";
  if (env.GROQ_API_KEY) return "groq";
  if (env.XAI_API_KEY) return "xai";
  return "ollama";
}

/** Package-manager detection lives in runtime.ts (shared with `rax demo`). */
export { detectPackageManager };

export interface CreateProjectInput {
  readonly projectName: string;
  readonly template: TemplateName;
  readonly provider: Provider;
  readonly packageManager: PackageManager;
  /** Directory the project folder is created in (usually process.cwd()). */
  readonly cwd: string;
  /**
   * Optional explicit framework range. Left undefined by `rax init` so the
   * engine's W0.1 own-version truth applies.
   */
  readonly version?: string;
}

/**
 * The delegation seam: builds `ScaffoldOptions` and calls the engine's
 * `scaffold()`. Everything generated here (version pin, env guard, README,
 * next steps) comes from create-reactive-agent; init.ts owns only UX.
 */
export async function createProject(input: CreateProjectInput): Promise<ScaffoldResult> {
  const targetDir = join(input.cwd, input.projectName);
  let provider = input.provider;
  if (input.template === "cloudflare-worker" && provider !== "openai") {
    // Mirrors the engine CLI rule: the edge runtime is only verified on
    // OpenAI (fetch-based, workerd-safe), so pin it rather than scaffold a
    // project that cannot run.
    provider = "openai";
  }
  return scaffold({
    dir: targetDir,
    projectName: input.projectName,
    template: input.template,
    provider,
    packageManager: input.packageManager,
    ...(input.version !== undefined ? { version: input.version } : {}),
  });
}

function helpText(): string {
  // One template per row: on one row the list ran to 133 columns.
  const names = validTemplateNames().join(`\n${" ".repeat(23)}`);
  return `
  Usage: rax init <name> [options]

  Scaffold a new reactive-agents project from a template.
  Delegates to the create-reactive-agent template engine.

  Arguments:
    <name>             Project directory and package name to create:
                       lowercase, no spaces (e.g. my-agent)

  Options (--flag value or --flag=value, before or after <name>):
    --template <type>  Template (default: ${DEFAULT_TEMPLATE}):
                       ${names}
    --provider <name>  LLM provider (default: detected from your API
                       key env vars, else ollama):
                       ${listProviders().join(" | ")}
    --help, -h         Show this help

  Examples:
    rax init my-agent
    rax init my-agent --template with-tools
    rax init my-agent --template=streaming --provider=openai
`.trimEnd();
}

export function runInit(args: string[]): void {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(helpText());
    return;
  }

  let request: InitRequest;
  try {
    request = parseInitArgs(args);
  } catch (error) {
    console.error(fail(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }

  // An explicit --provider wins; otherwise the API keys in the environment decide.
  const detectedProvider = request.provider ?? detectProviderFromEnv(process.env);
  const packageManager = detectPackageManager();

  if (request.template === "cloudflare-worker" && request.provider && request.provider !== "openai") {
    console.log(info("cloudflare-worker pins the provider to OpenAI (edge-compatible)."));
  }

  banner("rax init", `Creating "${request.projectName}" with template "${request.template}"`);
  console.log(
    info(
      `Creating project "${request.projectName}" with template "${request.template}" (provider: ${detectedProvider})...`,
    ),
  );

  void createProject({
    projectName: request.projectName,
    template: request.template,
    provider: detectedProvider,
    packageManager,
    cwd: process.cwd(),
  })
    .then((result) => {
      console.log(success(`Created ${result.files.length} files:`));
      for (const file of result.files) {
        console.log(`  - ${file}`);
      }
      console.log(section("Next Steps"));
      result.nextSteps.forEach((step, i) => {
        console.log(kv(String(i + 1), step));
      });
      console.log(info(AGENTS_MD_HINT));
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(fail(message));
      process.exit(1);
    });
}
