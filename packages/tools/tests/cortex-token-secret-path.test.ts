// Run: bun run repo test packages/tools/tests/cortex-token-secret-path.test.ts
//
// The Cortex operator token file (<home>/.reactive-agents/cortex/token) is a
// credential: file tools and shell-execute path confinement must refuse it even
// when the home directory is an allowed root.
import { describe, expect, it } from "bun:test";

import { isCortexTokenPath, isSecretPath, isSecretPathReal } from "../src/skills/file-root.js";
import { checkShellPaths } from "../src/skills/shell-path-guard.js";

const home = "/home/someone";
const token = `${home}/.reactive-agents/cortex/token`;
const homeRoot = [{ path: home, access: "read-write" as const }];

describe("Cortex token is a secret path", () => {
  it("isSecretPath flags the token inside and outside the root", () => {
    expect(isSecretPath(home, token)).toBe(true);
    expect(isSecretPath("/ws", token)).toBe(true);
    expect(isSecretPath(home, `${home}/.reactive-agents/cortex/token/`)).toBe(true);
  });

  it("isSecretPathReal flags it (file tools)", async () => {
    expect(await isSecretPathReal(home, token)).toBe(true);
  });

  it("leaves unrelated cortex/token paths allowed", () => {
    expect(isSecretPath(home, `${home}/cortex/token`)).toBe(false);
    expect(isSecretPath(home, `${home}/.reactive-agents/cortex/tokens.md`)).toBe(false);
    expect(isSecretPath(home, `${home}/.reactive-agents/other/token`)).toBe(false);
    expect(isCortexTokenPath("/srv/app/cortex/token")).toBe(false);
  });

  it("checkShellPaths refuses cat ~/.reactive-agents/cortex/token, even with home as a root", () => {
    for (const cmd of [
      "cat ~/.reactive-agents/cortex/token",
      `cat ${token}`,
      `cat "${token}"`,
    ]) {
      const v = checkShellPaths(cmd, cmd, "/ws", homeRoot, home);
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.error).toContain("Cortex operator token");
    }
  });

  it("checkShellPaths refuses a relative path from a home-rooted sandbox", () => {
    const cmd = "cat .reactive-agents/cortex/token";
    const v = checkShellPaths(cmd, cmd, home, [], home);
    expect(v.ok).toBe(false);
  });

  it("checkShellPaths still allows an ordinary home file and cortex/token elsewhere", () => {
    const a = checkShellPaths("cat ~/notes.md", "cat ~/notes.md", "/ws", homeRoot, home);
    expect(a.ok).toBe(true);
    const b = checkShellPaths("cat cortex/token", "cat cortex/token", "/ws", [], home);
    expect(b.ok).toBe(true);
  });
});
