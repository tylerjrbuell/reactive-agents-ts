import { describe, expect, spyOn, test } from "bun:test";
import { runAutonomic } from "../src/commands/autonomic.js";
import { runAutonomicAlias, runReflex } from "../src/commands/reflex.js";
import { runBot } from "../src/commands/bot.js";
import { printCortexHelp } from "../src/commands/cortex.js";

async function capture(run: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((...p: unknown[]) => {
    out.push(p.map(String).join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation((...p: unknown[]) => {
    err.push(p.map(String).join(" "));
  });
  try {
    await run();
    return { stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("rax reflex help", () => {
  for (const flag of [[], ["--help"], ["-h"], ["help"]]) {
    test(`reflex ${flag.join(" ") || "(no args)"} prints the reflex banner`, async () => {
      const { stdout } = await capture(() => runReflex(flag));
      expect(stdout).toContain("rax reflex");
      expect(stdout).toContain("deprecated alias");
      expect(stdout).not.toContain("Usage: rax autonomic");
    });
  }

  test("autonomic alias warns on stderr and still prints help", async () => {
    const { stdout, stderr } = await capture(() => runAutonomicAlias(["--help"]));
    expect(stderr).toContain("rax autonomic is deprecated");
    expect(stdout).toContain("Usage: rax reflex");
  });

  test("reflex, bot and cortex help state the term mapping, brace-free", async () => {
    const reflex = await capture(() => runReflex(["--help"]));
    expect(reflex.stdout).toContain("Reflex (also called: trigger, automation)");
    const bot = await capture(() => runBot(["--help"]));
    expect(bot.stdout).toContain("Autonomic / Bot (persistent agent)");
    const cortex = await capture(async () => printCortexHelp());
    expect(cortex.stdout).toContain("bot -> autonomic.*");
    expect(cortex.stdout).toContain("trigger, automation -> reflex.*");
    for (const line of [
      ...reflex.stdout.split("\n"),
      ...bot.stdout.split("\n"),
      ...cortex.stdout.split("\n"),
    ].filter((l) => l.includes("also called") || l.includes("persistent agent") || l.includes("->"))) {
      expect(line).not.toMatch(/[{}]/);
    }
  });

  test("subcommand help shows the invoked command name", async () => {
    for (const sub of ["create", "list", "runs", "trigger-options"]) {
      const viaReflex = await capture(() => runReflex([sub, "--help"]));
      expect(viaReflex.stdout).toContain(`rax reflex ${sub}`);
      expect(viaReflex.stdout).not.toContain("rax autonomic");
      const viaAlias = await capture(() => runAutonomicAlias([sub, "--help"]));
      expect(viaAlias.stdout).toContain(`rax autonomic ${sub}`);
      expect(viaAlias.stdout).not.toContain("rax reflex");
    }
  });

  test("runAutonomic --help still works", async () => {
    const { stdout } = await capture(() => runAutonomic(["--help"]));
    expect(stdout).toContain("Usage: rax autonomic");
  });
});
