/**
 * AgentConfig → TypeScript source ("config as code").
 *
 * Prints the builder chain that reproduces an `AgentConfig`. It reads the same
 * call list that `agentConfigToBuilder()` applies (`agentConfigToBuilderCalls`),
 * so the printed code and the live builder cannot drift apart.
 *
 * Secrets never appear in the output. MCP `env` and `headers` values, secret
 * stdio args, credential-bearing URLs and any string under a secret-looking key
 * (`apiKey`, `clientSecret`, `privateKey`, `token`, `password`, ...) print as
 * `process.env.NAME ?? ""`. The rules live in `./secrets.ts`.
 */
import type { AgentConfig } from "../agent-config.js";
import { HarnessProfile, type HarnessProfileName } from "../capabilities/profile.js";
import { agentConfigToBuilderCalls, type BuilderCall } from "./config-calls.js";
import { envName, redactSecrets, urlHasCredentials } from "./secrets.js";

/** Options for {@link agentConfigToSource}. */
export interface AgentConfigSourceOptions {
  /**
   * `"module"` prints an `import` line and an exported `const`.
   * `"expression"` prints only the builder chain.
   * Default: `"module"`.
   */
  readonly format?: "module" | "expression";
  /** Package to import `ReactiveAgents` from. Default: `"reactive-agents"`. */
  readonly importFrom?: string;
  /**
   * End the chain with `.build()`. When `false`, the chain stops at the
   * configured builder. Default: `true`.
   */
  readonly build?: boolean;
}

/** A secret replaced by an environment variable reference (`prefix` is printed before its value). */
class EnvRef {
  constructor(
    readonly name: string,
    readonly prefix?: string,
  ) {}
}

const INDENT = "  ";
const INLINE_MAX = 72;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof EnvRef);

const toEnvRef = (name: string, prefix?: string): EnvRef => new EnvRef(name, prefix);

const methodHint = (method: string): string => {
  if (method === "withMCP") return "MCP";
  return method.replace(/^with(out)?/, "");
};

/**
 * The env name for a URL with credentials passed as a positional arg
 * (`withRemoteAgent(name, url)`): the name the Agent Spec export gives the same
 * field (`AGENTTOOLS_<NAME>_REMOTEURL`), else `<METHOD>_ARG_<i>`.
 */
const positionalUrlName = (c: BuilderCall, i: number): string =>
  c.method === "withRemoteAgent" && typeof c.args[0] === "string"
    ? envName(["agentTools", c.args[0], "remoteUrl"])
    : envName([methodHint(c.method), "ARG", String(i)]);

const printKey = (key: string): string => (IDENTIFIER.test(key) ? key : JSON.stringify(key));

const isScalar = (v: unknown): boolean => !Array.isArray(v) && !isRecord(v);

/** Print a value as a TypeScript expression at the given indent level. */
const printValue = (value: unknown, level: number): string => {
  if (value instanceof EnvRef) {
    const ref = `process.env.${value.name} ?? ""`;
    return value.prefix ? `${JSON.stringify(value.prefix)} + (${ref})` : ref;
  }
  if (value === undefined) return "undefined";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
    return JSON.stringify(value);
  }
  const pad = INDENT.repeat(level + 1);
  const close = INDENT.repeat(level);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((v) => printValue(v, level + 1));
    const inline = `[${items.join(", ")}]`;
    if (value.every(isScalar) && inline.length <= INLINE_MAX) return inline;
    return `[\n${items.map((i) => `${pad}${i},`).join("\n")}\n${close}]`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    const items = entries.map(([k, v]) => `${printKey(k)}: ${printValue(v, level + 1)}`);
    const inline = `{ ${items.join(", ")} }`;
    if (entries.every(([, v]) => isScalar(v)) && inline.length <= INLINE_MAX) return inline;
    return `{\n${items.map((i) => `${pad}${i},`).join("\n")}\n${close}}`;
  }
  return JSON.stringify(value) ?? "undefined";
};

/** `HarnessProfile.<name>()` when the patch is exactly a named preset. */
const profileExpression = (arg: unknown): string | undefined => {
  if (!isRecord(arg) || typeof arg["name"] !== "string") return undefined;
  const name = arg["name"];
  if (name !== "lean" && name !== "balanced" && name !== "intelligent") return undefined;
  const preset: HarnessProfileName = name;
  return JSON.stringify(HarnessProfile[preset]()) === JSON.stringify(arg) ? `HarnessProfile.${preset}()` : undefined;
};

const printCall = (c: BuilderCall): { readonly line: string; readonly usesProfile: boolean } => {
  if (c.method === "withProfile") {
    const expr = profileExpression(c.args[0]);
    if (expr) return { line: `.withProfile(${expr})`, usesProfile: true };
  }
  // A JSON Schema holds field names, never secrets: a property named `headers` must print as-is.
  const args = c.args.map((a, i) =>
    printValue(
      c.method === "withOutputSchema"
        ? a
        : typeof a === "string" && urlHasCredentials(a)
          ? toEnvRef(positionalUrlName(c, i))
          : redactSecrets(a, [methodHint(c.method)], toEnvRef),
      1,
    ),
  );
  return { line: `.${c.method}(${args.join(", ")})`, usesProfile: false };
};

/**
 * Print TypeScript that builds the agent described by an `AgentConfig`.
 *
 * The output is a `ReactiveAgents.create()` chain with one call per
 * {@link agentConfigToBuilderCalls} entry, in the same order, so evaluating it
 * gives the same builder as `agentConfigToBuilder(config)`. Formatting is
 * deterministic: the same config always prints the same text.
 *
 * Secrets are never printed. MCP `env` values print as `process.env.<KEY>`,
 * MCP `headers` values as `process.env.MCP_<SERVER>_<HEADER>`, and strings
 * under a secret-looking key (`apiKey`, `clientSecret`, `privateKey`, `token`,
 * `password`, ...) or URLs with credentials (userinfo, a credential query
 * parameter, or a secret path segment such as `/v1/sk-.../mcp`; see
 * `redactUrlSecrets`) as an upper-snake name built from where they sit (a
 * gateway webhook `secret` on `/hook` becomes `process.env.GATEWAY_HOOK_SECRET`,
 * a remote agent URL `process.env.AGENTTOOLS_<NAME>_REMOTEURL`). Secret MCP stdio args print as
 * `process.env.MCP_<SERVER>_<FLAG>`. Each reference ends in `?? ""`.
 *
 * `outputSchema` prints as `.withOutputSchema(<JSON Schema>, options)`.
 * `outputSchemaOptions` without an `outputSchema` print as a comment, so add
 * `.withOutputSchema(schema, options)` yourself.
 *
 * @param config - The agent configuration to print.
 * @param options - Output format; see {@link AgentConfigSourceOptions}.
 * @returns TypeScript source text.
 *
 * @example
 * ```typescript
 * agentConfigToSource({ name: "helper", provider: "anthropic", execution: { maxIterations: 5 } });
 * // import { ReactiveAgents } from "reactive-agents";
 * //
 * // export const agent = await ReactiveAgents.create()
 * //   .withName("helper")
 * //   .withProvider("anthropic")
 * //   .withMaxIterations(5)
 * //   .build();
 * ```
 */
export function agentConfigToSource(config: AgentConfig, options: AgentConfigSourceOptions = {}): string {
  const format = options.format ?? "module";
  const build = options.build ?? true;
  const importFrom = options.importFrom ?? "reactive-agents";

  const printed = agentConfigToBuilderCalls(config).map(printCall);
  const lines = printed.map((p) => `${INDENT}${p.line}`);
  if (config.outputSchemaOptions && !config.outputSchema) {
    const opts = printValue(config.outputSchemaOptions, 1);
    const oneLine = opts.includes("\n") ? JSON.stringify(config.outputSchemaOptions) : opts;
    lines.push(`${INDENT}// .withOutputSchema(schema, ${oneLine}) — no outputSchema in this config`);
  }
  if (build) lines.push(`${INDENT}.build()`);
  const chain = ["ReactiveAgents.create()", ...lines].join("\n");

  if (format === "expression") return chain;

  const imports = printed.some((p) => p.usesProfile) ? "HarnessProfile, ReactiveAgents" : "ReactiveAgents";
  const declaration = build ? `export const agent = await ${chain};` : `export const builder = ${chain};`;
  return `import { ${imports} } from ${JSON.stringify(importFrom)};\n\n${declaration}\n`;
}
