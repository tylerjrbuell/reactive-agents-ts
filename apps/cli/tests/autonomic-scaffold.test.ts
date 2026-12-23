import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAutonomicScaffold, runAutonomicValidate } from "../src/commands/autonomic-scaffold.js";

describe("rax autonomic scaffold & validate CLI commands", () => {
  let tmpDir: string;
  let origExitCode: number | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ra-cli-scaffold-"));
    origExitCode = process.exitCode as number | undefined;
    process.exitCode = 0;
  });

  afterEach(() => {
    process.exitCode = origExitCode;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("scaffold writes a 7-standard manifest and validate passes on it", async () => {
    const outPath = join(tmpDir, "ci-bot.json");
    await runAutonomicScaffold([
      "ci-failure-responder",
      "--id",
      "my-ci-bot",
      "--precheck",
      "printf ok",
      "--session-mode",
      "home-chat",
      "--delivery",
      "home-chat",
      "--out",
      outPath,
      "--json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    const saved = JSON.parse(readFileSync(outPath, "utf8")) as {
      bot: { id: string };
      triggers: Array<{ flowControl: { precheckCommand: string }; config: { runContext: string } }>;
    };
    expect(saved.bot.id).toBe("my-ci-bot");
    expect(saved.triggers[0]!.flowControl.precheckCommand).toBe("printf ok");
    expect(saved.triggers[0]!.config.runContext).toBe("home-chat");

    await runAutonomicValidate([outPath, "--json"]);
    expect(process.exitCode).toBe(0);
  });

  test("validate sets exitCode 1 when manifest has readiness errors", async () => {
    const badPath = join(tmpDir, "bad.json");
    writeFileSync(
      badPath,
      JSON.stringify({
        bot: { id: "" },
        triggers: [],
      }),
      "utf8",
    );

    await runAutonomicValidate([badPath, "--json"]);
    expect(process.exitCode).toBe(1);
  });
});
