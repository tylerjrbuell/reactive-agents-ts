// Run: bun run repo test packages/core/tests/paths.test.ts
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "bun:test";
import { resolveReactiveAgentsHome } from "../src/index.js";

describe("resolveReactiveAgentsHome", () => {
  it("prefers REACTIVE_AGENTS_HOME over HOME and USERPROFILE", () => {
    const result = resolveReactiveAgentsHome({
      REACTIVE_AGENTS_HOME: "/tmp/custom-ra-home",
      HOME: "/tmp/ignored-home",
      USERPROFILE: "/tmp/ignored-profile",
    });

    expect(result).toBe("/tmp/custom-ra-home");
  }, 15000);

  it("trims whitespace around REACTIVE_AGENTS_HOME", () => {
    const result = resolveReactiveAgentsHome({
      REACTIVE_AGENTS_HOME: "  /tmp/trimmed-ra-home  ",
      HOME: "/tmp/ignored-home",
    });

    expect(result).toBe("/tmp/trimmed-ra-home");
  }, 15000);

  it("falls back to HOME when REACTIVE_AGENTS_HOME is unset or blank", () => {
    expect(
      resolveReactiveAgentsHome({
        HOME: "/tmp/fake-home",
      }),
    ).toBe(join("/tmp/fake-home", ".reactive-agents"));

    expect(
      resolveReactiveAgentsHome({
        REACTIVE_AGENTS_HOME: "   ",
        HOME: "/tmp/fake-home",
      }),
    ).toBe(join("/tmp/fake-home", ".reactive-agents"));
  }, 15000);

  it("falls back to USERPROFILE when REACTIVE_AGENTS_HOME and HOME are unset or blank", () => {
    const result = resolveReactiveAgentsHome({
      REACTIVE_AGENTS_HOME: "",
      HOME: "   ",
      USERPROFILE: "/tmp/win-profile",
    });

    expect(result).toBe(join("/tmp/win-profile", ".reactive-agents"));
  }, 15000);

  it("falls back to os.homedir() when env has no home overrides", () => {
    const result = resolveReactiveAgentsHome({});

    expect(result).toBe(join(homedir(), ".reactive-agents"));
  }, 15000);

  it("evaluates process.env dynamically at call time rather than module load", () => {
    const savedRaHome = process.env.REACTIVE_AGENTS_HOME;
    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;

    try {
      process.env.REACTIVE_AGENTS_HOME = "/tmp/dynamic-home-1";
      expect(resolveReactiveAgentsHome()).toBe("/tmp/dynamic-home-1");

      process.env.REACTIVE_AGENTS_HOME = "/tmp/dynamic-home-2";
      expect(resolveReactiveAgentsHome()).toBe("/tmp/dynamic-home-2");

      delete process.env.REACTIVE_AGENTS_HOME;
      process.env.HOME = "/tmp/dynamic-user-home";
      expect(resolveReactiveAgentsHome()).toBe(
        join("/tmp/dynamic-user-home", ".reactive-agents"),
      );

      delete process.env.HOME;
      delete process.env.USERPROFILE;
      expect(resolveReactiveAgentsHome()).toBe(
        join(homedir(), ".reactive-agents"),
      );
    } finally {
      if (savedRaHome === undefined) {
        delete process.env.REACTIVE_AGENTS_HOME;
      } else {
        process.env.REACTIVE_AGENTS_HOME = savedRaHome;
      }
      if (savedHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = savedHome;
      }
      if (savedUserProfile === undefined) {
        delete process.env.USERPROFILE;
      } else {
        process.env.USERPROFILE = savedUserProfile;
      }
    }
  }, 15000);
});
