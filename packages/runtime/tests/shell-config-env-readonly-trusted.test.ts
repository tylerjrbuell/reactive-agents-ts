// Run: bun test packages/runtime/tests/shell-config-env-readonly-trusted.test.ts --timeout 15000
//
// Pins the serializable shell knobs `tools.terminal.{env, readOnlyShell, trustedCommands}`:
// the exact decode accepts them, they round-trip through the builder, and the
// shell registration the builder makes carries them into the handler (env
// reaches the child, read-only mode refuses a write, trusted rules classify).
import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import {
  resolveToolEffect,
  scopedShellToolFor,
  shellExecuteHandler,
  shellExecuteToolFor,
} from "@reactive-agents/tools";
import { AgentConfigSchema, agentConfigToBuilder, type AgentConfig } from "../src/agent-config.js";
import { resolveShellRegistration } from "../src/builder/build-effect/tool-init-layer.js";
import { agentConfigToSource } from "../src/builder/config-source.js";
import { ReactiveAgents } from "../src/builder.js";

const exactDecode = (input: unknown): AgentConfig =>
  Schema.decodeUnknownSync(AgentConfigSchema)(input, { errors: "all", onExcessProperty: "error" });

const terminal = { readOnlyShell: true, trustedCommands: ["bun test"] };

const registrationFor = (t: Parameters<typeof resolveShellRegistration>[0]) =>
  resolveShellRegistration(t, [], scopedShellToolFor, shellExecuteToolFor);

describe("AgentConfig tools.terminal readOnlyShell / trustedCommands (env is code-only)", () => {
  it("the exact decode accepts the two serialized fields", () => {
    const decoded = exactDecode({ name: "shell-knobs", provider: "test", tools: { terminal } });
    expect(decoded.tools?.terminal).toEqual(terminal);
  });

  it("the exact decode rejects `env` (excess property): secrets never enter a config", () => {
    expect(() =>
      exactDecode({ name: "k", provider: "test", tools: { terminal: { env: { A: "1" } } } }),
    ).toThrow();
  });

  it("round-trips through the builder and back to config", async () => {
    const back = (await agentConfigToBuilder({ name: "shell-knobs", provider: "test", tools: { terminal } })).toConfig();
    expect(back.tools?.terminal).toEqual(terminal);
  });

  it("withTools({ terminal }) records readOnlyShell/trustedCommands but never env or its values", () => {
    const cfg = ReactiveAgents.create()
      .withProvider("test")
      .withTools({ terminal: { env: { CORTEX_RUN_TOKEN: "secret" }, ...terminal } })
      .toConfig();
    expect(cfg.tools?.terminal).toEqual(terminal);
    const json = JSON.stringify(cfg);
    expect(json).not.toContain("secret");
    expect(json).not.toContain("CORTEX_RUN_TOKEN");
  });

  it("the registration config carries env (in memory) plus the two fields", () => {
    const reg = registrationFor({ ...terminal, env: { A: "1" } });
    expect(reg?.config?.env).toEqual({ A: "1" });
    expect(reg?.config?.readOnlyShell).toBe(true);
    expect(reg?.config?.trustedCommands).toEqual(["bun test"]);
  });

  it("env reaches the spawned command", async () => {
    const reg = registrationFor({ additionalCommands: ["env"], env: { RA_SHELL_PROBE: "probe-value" } });
    const out = await Effect.runPromise(shellExecuteHandler(reg?.config)({ command: "env" }));
    expect(JSON.stringify(out)).toContain("RA_SHELL_PROBE=probe-value");
  }, 15000);

  it("readOnlyShell refuses a write command", async () => {
    const reg = registrationFor({ additionalCommands: ["touch"], readOnlyShell: true });
    const result = await Effect.runPromise(shellExecuteHandler(reg?.config)({ command: "touch ro-probe.txt" }));
    expect(JSON.stringify(result)).toContain('"executed":false');
  }, 15000);

  it("allowlistMode round-trips through the builder and reaches the registration config", async () => {
    const t = { allowlistMode: "classifier" as const };
    const back = (await agentConfigToBuilder({ name: "al", provider: "test", tools: { terminal: t } })).toConfig();
    expect(back.tools?.terminal).toEqual(t);
    expect(exactDecode({ name: "al", provider: "test", tools: { terminal: t } }).tools?.terminal).toEqual(t);
    expect(registrationFor(t)?.config?.allowlistMode).toBe("classifier");
    expect(() =>
      exactDecode({ name: "al", provider: "test", tools: { terminal: { allowlistMode: "bogus" } } }),
    ).toThrow();
  });

  it("trustedCommands lifts a matching runner to write", () => {
    const reg = registrationFor({ additionalCommands: ["bun"], trustedCommands: ["bun test"] });
    expect(resolveToolEffect(reg!.definition, { command: "bun test" })).toBe("write");
  });
});
