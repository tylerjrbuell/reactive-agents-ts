// Pins buildHostShellEnv credential forwarding for gh / gws: a keyring-backed
// login needs the D-Bus session address and runtime dir, but only a shell that
// was granted the CLI and holds no token ever receives them.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { homedir } from "node:os";
import { buildHostShellEnv } from "../../src/skills/shell-host-process.js";
import { classifyShellCommand } from "../../src/skills/shell-command-effect.js";

const KEYS = [
  "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_CONFIG_DIR", "XDG_CONFIG_HOME", "HOME",
  "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "GOOGLE_WORKSPACE_CLI_TOKEN",
  "GOOGLE_WORKSPACE_CLI_CONFIG_DIR", "CORTEX_RUN_TOKEN",
] as const;

describe("buildHostShellEnv keyring env", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.HOME = "/home/real";
    process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
    process.env.XDG_RUNTIME_DIR = "/run/user/1000";
    process.env.XDG_CONFIG_HOME = "/home/real/.config";
    process.env.CORTEX_RUN_TOKEN = "run-secret";
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test("gh granted, no token: config dir + D-Bus + runtime dir; HOME stays sandboxed", () => {
    const env = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, ["gh"]);
    expect(env.GH_CONFIG_DIR).toBe("/home/real/.config/gh");
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
    expect(env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
    expect(env.HOME).toBe("/tmp/sbx");
    expect(env.XDG_CONFIG_HOME).toBeUndefined();
    expect(env.CORTEX_RUN_TOKEN).toBeUndefined();
  });

  test("gh not granted: none of the credential env is forwarded", () => {
    process.env.GH_TOKEN = "t";
    const env = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, ["ls"]);
    for (const k of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "GH_CONFIG_DIR", "GH_TOKEN"]) {
      expect(env[k]).toBeUndefined();
    }
  });

  test("gh granted with a non-empty token: token forwarded, no keyring env", () => {
    process.env.GH_TOKEN = "ghp_x";
    const env = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, ["gh"]);
    expect(env.GH_TOKEN).toBe("ghp_x");
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(env.XDG_RUNTIME_DIR).toBeUndefined();
  });

  test("empty GH_TOKEN is not forwarded and the keyring env is used", () => {
    process.env.GH_TOKEN = "";
    const env = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, ["gh"]);
    expect("GH_TOKEN" in env).toBe(false);
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
  });

  test("empty D-Bus address is skipped", () => {
    process.env.DBUS_SESSION_BUS_ADDRESS = "";
    const env = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, ["gh"]);
    expect("DBUS_SESSION_BUS_ADDRESS" in env).toBe(false);
    expect(env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
  });

  test("HOME unset: config dirs fall back to os.homedir()", () => {
    delete process.env.HOME;
    delete process.env.XDG_CONFIG_HOME;
    const env = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, ["gh", "gws"]);
    const real = homedir();
    expect(env.GH_CONFIG_DIR).toBe(`${real}/.config/gh`);
    expect(env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR).toBe(`${real}/.config/gws`);
  });

  test("gws granted without token forwards keyring env; with token it does not", () => {
    expect(buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, ["gws"]).XDG_RUNTIME_DIR).toBe("/run/user/1000");
    process.env.GOOGLE_WORKSPACE_CLI_TOKEN = "tok";
    const env = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, ["gws"]);
    expect(env.XDG_RUNTIME_DIR).toBeUndefined();
    expect(env.GOOGLE_WORKSPACE_CLI_TOKEN).toBe("tok");
  });
});

describe("classifier: gh / gws credential stores are secret paths", () => {
  test.each(["cat ~/.config/gh/hosts.yml", "cat /home/u/.config/gws/credentials.enc"])("%s is not read-safe", (cmd) => {
    const c = classifyShellCommand(cmd);
    expect(c.effect).toBe("unknown");
    expect(c.matchedRule).toBe("secret-path");
  });
  test("gh auth status is unaffected", () => {
    expect(classifyShellCommand("gh auth status").matchedRule).not.toBe("secret-path");
  });
});
