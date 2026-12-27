import { describe, expect, it, afterEach } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  HOME_FOLDER_TRUST_NOTICE,
  makeTrustGrantStore,
} from "@reactive-agents/core";
import { checkOrPromptWorkspaceTrust, formatWorkspaceTrustPrompt } from "../src/workspace-trust.js";
import { runTrust } from "../src/commands/trust.js";
import { loadLocalTrustGrants } from "../src/commands/trust-store-local.js";
import type { TrustPrompt } from "../src/agent-file.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CLI workspace trust gate & rax trust workspace parity (Item 355)", () => {
  it("prompts interactively for an untrusted workspace, persists on Yes, and skips prompt on second open", async () => {
    const dir = makeTempDir("ra-cli-ws-");
    const repoDir = join(dir, "repo");
    const fakeHome = join(dir, "home");
    const storePath = join(dir, "trust-grants.json");
    mkdirSync(repoDir);
    mkdirSync(fakeHome);

    let askCount = 0;
    let lastPrompt = "";
    const prompt: TrustPrompt = {
      interactive: true,
      ask: async (q) => {
        askCount++;
        lastPrompt = q;
        return "y";
      },
    };

    const first = await checkOrPromptWorkspaceTrust(repoDir, {
      storePath,
      homeDir: fakeHome,
      env: {},
      prompt,
      mcpServers: [{ name: "local-db", command: "bun", args: ["run", "mcp.ts"] }],
    });

    expect(first.outcome).toBe("trusted");
    if (first.outcome === "trusted") {
      expect(first.persisted).toBe(true);
      expect(first.status.persistence).toBe("persistent");
    }
    expect(askCount).toBe(1);
    expect(lastPrompt).toContain("Trust this workspace?");
    expect(lastPrompt).toContain("local-db");

    // Second open does not prompt again.
    const second = await checkOrPromptWorkspaceTrust(repoDir, {
      storePath,
      homeDir: fakeHome,
      env: {},
      prompt,
    });
    expect(second.outcome).toBe("trusted");
    expect(askCount).toBe(1);
  });

  it("enforces session-only trust for $HOME and never persists $HOME to trust-grants.json", async () => {
    const dir = makeTempDir("ra-cli-ws-home-");
    const fakeHome = join(dir, "home");
    const storePath = join(dir, "trust-grants.json");
    mkdirSync(fakeHome);

    let lastPrompt = "";
    const prompt: TrustPrompt = {
      interactive: true,
      ask: async (q) => {
        lastPrompt = q;
        return "yes";
      },
    };

    const decision = await checkOrPromptWorkspaceTrust(fakeHome, {
      storePath,
      homeDir: fakeHome,
      env: {},
      prompt,
    });

    expect(decision.outcome).toBe("trusted");
    if (decision.outcome === "trusted") {
      expect(decision.persisted).toBe(false);
      expect(decision.status.isHomeDirectory).toBe(true);
      expect(decision.status.persistence).toBe("session-only");
      expect(decision.status.notice).toBe(HOME_FOLDER_TRUST_NOTICE);
    }
    expect(lastPrompt).toContain(HOME_FOLDER_TRUST_NOTICE);
    expect(existsSync(storePath)).toBe(false);
  });

  it("never hangs in non-interactive / CI mode and supports --yes and read-only modes", async () => {
    const dir = makeTempDir("ra-cli-ws-ci-");
    const repoDir = join(dir, "repo");
    const fakeHome = join(dir, "home");
    const storePath = join(dir, "trust-grants.json");
    mkdirSync(repoDir);
    mkdirSync(fakeHome);

    const nonInteractivePrompt: TrustPrompt = {
      interactive: false,
      ask: async () => {
        throw new Error("Should never prompt off-TTY");
      },
    };

    // Read-only without local MCP returns read-only immediately.
    const ro = await checkOrPromptWorkspaceTrust(repoDir, {
      storePath,
      homeDir: fakeHome,
      env: { CI: "true" },
      readOnly: true,
      prompt: nonInteractivePrompt,
    });
    expect(ro.outcome).toBe("read-only");

    // Non-interactive without --yes returns untrusted-non-interactive without hanging.
    const ciBlocked = await checkOrPromptWorkspaceTrust(repoDir, {
      storePath,
      homeDir: fakeHome,
      env: { CI: "true" },
      prompt: nonInteractivePrompt,
    });
    expect(ciBlocked.outcome).toBe("untrusted-non-interactive");

    // --yes accepts non-interactively and persists for normal repos.
    const accepted = await checkOrPromptWorkspaceTrust(repoDir, {
      storePath,
      homeDir: fakeHome,
      env: { CI: "true" },
      yes: true,
      prompt: nonInteractivePrompt,
    });
    expect(accepted.outcome).toBe("trusted");
    if (accepted.outcome === "trusted") {
      expect(accepted.persisted).toBe(true);
    }
  });

  it("declines cleanly when user answers No at interactive prompt", async () => {
    const dir = makeTempDir("ra-cli-ws-decline-");
    const repoDir = join(dir, "repo");
    const fakeHome = join(dir, "home");
    mkdirSync(repoDir);
    mkdirSync(fakeHome);

    const store = await Effect.runPromise(makeTrustGrantStore());
    const decision = await checkOrPromptWorkspaceTrust(repoDir, {
      store,
      homeDir: fakeHome,
      env: {},
      prompt: { interactive: true, ask: async () => "n" },
    });

    expect(decision.outcome).toBe("declined");
  });

  it("supports `rax trust workspace add|list|revoke` parity including symlink canonicalization and $HOME guard", async () => {
    const dir = makeTempDir("ra-cli-ws-cmd-");
    const realRepo = join(dir, "real-repo");
    const linkRepo = join(dir, "link-repo");
    const fakeHome = join(dir, "home");
    const storePath = join(dir, "trust-grants.json");
    mkdirSync(realRepo);
    mkdirSync(fakeHome);
    symlinkSync(realRepo, linkRepo);

    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runTrust(argv, {
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
        homeDir: fakeHome,
        env: {},
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };

    // 1. Adding $HOME refuses to persist and prints the session-only notice.
    const homeRes = await run(["workspace", "add", fakeHome, "--local", "--store", storePath, "--json"]);
    expect(homeRes.code).toBe(0);
    const homeJson = JSON.parse(homeRes.out) as { persisted: boolean; persistence: string; notice: string };
    expect(homeJson.persisted).toBe(false);
    expect(homeJson.persistence).toBe("session-only");
    expect(homeJson.notice).toBe(HOME_FOLDER_TRUST_NOTICE);
    expect(loadLocalTrustGrants(storePath)).toHaveLength(0);

    // 2. Adding symlinked repo persists canonical realpath.
    const addRes = await run(["workspace", "add", linkRepo, "--local", "--store", storePath, "--json"]);
    expect(addRes.code).toBe(0);
    const addJson = JSON.parse(addRes.out) as { grant: { workspaceRoot: string } };
    expect(addJson.grant.workspaceRoot).toBe(realpathSync(realRepo));

    // 3. Listing shows the trusted workspace.
    const listRes = await run(["workspace", "list", "--local", "--store", storePath, "--json"]);
    expect(listRes.code).toBe(0);
    const listJson = JSON.parse(listRes.out) as { count: number; workspaces: Array<{ workspaceRoot: string }> };
    expect(listJson.count).toBe(1);
    expect(listJson.workspaces[0]?.workspaceRoot).toBe(realpathSync(realRepo));

    // 4. Revoking via real path revokes the grant added via symlink.
    const revokeRes = await run(["workspace", "revoke", realRepo, "--local", "--store", storePath, "--json"]);
    expect(revokeRes.code).toBe(0);
    const revokeJson = JSON.parse(revokeRes.out) as { revoked: boolean };
    expect(revokeJson.revoked).toBe(true);

    // 5. Listing is now empty.
    const afterRes = await run(["workspace", "list", "--local", "--store", storePath, "--json"]);
    const afterJson = JSON.parse(afterRes.out) as { count: number };
    expect(afterJson.count).toBe(0);
  });

  it("formats workspace trust prompt with home folder notice when applicable", () => {
    const text = formatWorkspaceTrustPrompt({
      canonicalPath: "/home/alice",
      isHomeDirectory: true,
      trusted: false,
      persistence: "untrusted",
      notice: HOME_FOLDER_TRUST_NOTICE,
    });
    expect(text).toContain("Trust this workspace?");
    expect(text).toContain("/home/alice");
    expect(text).toContain(HOME_FOLDER_TRUST_NOTICE);
  });
});
