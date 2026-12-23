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

const terminal = { env: { A: "1" }, readOnlyShell: true, trustedCommands: ["bun test"] };

const registrationFor = (t: NonNullable<AgentConfig["tools"]>["terminal"]) =>
  resolveShellRegistration(t, [], scopedShellToolFor, shellExecuteToolFor);

describe("AgentConfig tools.terminal env / readOnlyShell / trustedCommands", () => {
  it("the exact decode accepts the three fields", () => {
    const decoded = exactDecode({ name: "shell-knobs", provider: "test", tools: { terminal } });
    expect(decoded.tools?.terminal).toEqual(terminal);
  });

  it("round-trips through the builder and back to config", async () => {
    const back = (await agentConfigToBuilder({ name: "shell-knobs", provider: "test", tools: { terminal } })).toConfig();
    expect(back.tools?.terminal).toEqual(terminal);
  });

  it("withTools({ terminal }) records the fields in toConfig()", () => {
    const cfg = ReactiveAgents.create().withProvider("test").withTools({ terminal }).toConfig();
    expect(cfg.tools?.terminal).toEqual(terminal);
  });

  it("exports env values as environment references, never by value", () => {
    const source = agentConfigToSource({
      name: "shell-knobs",
      provider: "test",
      tools: { terminal: { env: { RUN_TOKEN: "s3cret-run-token" } } },
    });
    expect(source).not.toContain("s3cret-run-token");
    expect(source).toContain("process.env.RUN_TOKEN");
  });

  it("the registration config carries the three fields from a decoded config", async () => {
    const builder = await agentConfigToBuilder({ name: "k", provider: "test", tools: { terminal } });
    const reg = registrationFor(builder.toConfig().tools?.terminal);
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

  it("trustedCommands lifts a matching runner to write", () => {
    const reg = registrationFor({ additionalCommands: ["bun"], trustedCommands: ["bun test"] });
    expect(resolveToolEffect(reg!.definition, { command: "bun test" })).toBe("write");
  });
});
