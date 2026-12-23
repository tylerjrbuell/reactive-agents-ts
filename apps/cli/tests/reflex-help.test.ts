import { describe, expect, spyOn, test } from "bun:test";
import { runAutonomic } from "../src/commands/autonomic.js";
import { runAutonomicAlias, runReflex } from "../src/commands/reflex.js";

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

  test("runAutonomic --help still works", async () => {
    const { stdout } = await capture(() => runAutonomic(["--help"]));
    expect(stdout).toContain("Usage: rax autonomic");
  });
});
