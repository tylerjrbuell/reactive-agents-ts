import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { validateProjectName } from "../src/lib/project-name.js";

/**
 * An unknown --template / --provider / --pm used to fall back to the default
 * and exit 0 (`--template=nope` scaffolded "minimal"). The CLI now rejects it
 * with the valid list and writes nothing.
 */

const CLI = path.resolve(import.meta.dir, "../src/cli.ts");
let cwd: string;

beforeAll(() => {
  cwd = mkdtempSync(path.join(os.tmpdir(), "cra-cli-args-"));
});

afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function runCli(args: readonly string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    cwd,
    // No provider keys unless a test passes them: the default provider reads env.
    env: { PATH: process.env.PATH ?? "", HOME: cwd, ...extraEnv },
    timeout: 20_000,
  });
}

describe("create-reactive-agent flag validation", () => {
  test("unknown --template exits 1 with the valid list and writes nothing", () => {
    const r = runCli(["bad-template", "--template=nope", "--yes"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Invalid template: nope");
    expect(r.stderr).toContain("minimal");
    expect(r.stderr).toContain("with-approval-gates");
    expect(existsSync(path.join(cwd, "bad-template"))).toBe(false);
  });

  test("unknown --provider exits 1 with the valid list", () => {
    const r = runCli(["bad-provider", "--provider", "foo", "--yes"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Invalid provider: foo");
    expect(r.stderr).toContain("anthropic, openai, google, groq, xai, ollama");
    expect(existsSync(path.join(cwd, "bad-provider"))).toBe(false);
  });

  test("unknown --pm exits 1", () => {
    const r = runCli(["bad-pm", "--pm=pip", "--yes"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Invalid pm: pip");
  });

  // `My Agent` or `apps/agent` used to scaffold a project whose package.json
  // name npm refuses to install.
  test("an invalid project name exits 1 with the rule and an example, and writes nothing", () => {
    for (const bad of ["My-Agent", "my agent", "apps/agent", "../escape", ".", "_private"]) {
      const r = runCli([bad, "--yes"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`Invalid project name: "${bad}"`);
      expect(r.stderr).toContain("lowercase letters, digits");
      expect(r.stderr).toContain("Example: my-agent");
    }
    expect(readdirSync(cwd)).toEqual([]);
    expect(existsSync(path.join(cwd, "..", "escape"))).toBe(false);
  });

  test("validateProjectName accepts npm-style names", () => {
    for (const ok of ["my-agent", "agent2", "my.agent_v2", "a"]) {
      expect(validateProjectName(ok)).toBeUndefined();
    }
    expect(validateProjectName("a".repeat(215))).toContain("Invalid project name");
    expect(validateProjectName("node_modules")).toContain("Invalid project name");
  });

  // The Templates list padded names to 14 columns; longer names
  // (with-structured-output, with-approval-gates) pushed their descriptions out.
  test("--help lists every template with descriptions in one column", () => {
    const r = runCli(["--help"]);
    expect(r.status).toBe(0);
    const rows = r.stdout
      .slice(r.stdout.indexOf("Templates:"), r.stdout.indexOf("Example:"))
      .split("\n")
      .slice(1)
      .filter((line) => line.trim() !== "");
    expect(rows.length).toBe(7);
    const columns = rows.map((line) => {
      const gap = /^ {2}\S+ {2,}/.exec(line);
      return gap ? gap[0].length : -1;
    });
    expect(columns[0]).toBeGreaterThan(0);
    expect(new Set(columns).size).toBe(1);
  });

  test("valid flags still scaffold and exit 0", () => {
    const r = runCli(["ok-project", "--template=minimal", "--provider=ollama", "--pm=bun", "--yes"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readdirSync(path.join(cwd, "ok-project"))).toContain("package.json");
  });
});

// Audit P1-1: with no --provider, a keyless user was scaffolded onto anthropic
// and their first run died on "Missing ANTHROPIC_API_KEY". The default now
// follows `rax init`: the provider whose key is set, else ollama.
describe("default provider without --provider", () => {
  function defaultProviderOf(dir: string, extraEnv: Record<string, string>) {
    const r = runCli([dir, "--template=minimal", "--pm=bun", "--yes"], extraEnv);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    return /Provider: (\S+)/.exec(r.stdout)?.[1];
  }

  test("no provider key in the environment -> ollama", () => {
    expect(defaultProviderOf("default-keyless", {})).toBe("ollama");
    const entry = readFileSync(path.join(cwd, "default-keyless", "src", "index.ts"), "utf8");
    expect(entry).toContain('.withProvider("ollama")');
  });

  test("ANTHROPIC_API_KEY set -> anthropic", () => {
    expect(defaultProviderOf("default-anthropic", { ANTHROPIC_API_KEY: "sk-test" })).toBe("anthropic");
  });

  test("OPENAI_API_KEY set -> openai", () => {
    expect(defaultProviderOf("default-openai", { OPENAI_API_KEY: "sk-test" })).toBe("openai");
  });
});
