import { describe, it, expect, afterEach } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  buildApprovalKey,
  DEFAULT_MCP_APPROVALS_PATH,
  DEFAULT_MCP_AUTH_DIR,
  makeFileApprovalStore,
  MCPApprovalStore,
  MCPApprovalStoreLive,
  resolveMcpApprovalsPath,
  resolveMcpAuthDir,
  approveMcpImage,
  isMcpImageApproved,
} from "../../../src/index.js";

const dirs: string[] = [];
const savedReactiveAgentsHome = process.env.REACTIVE_AGENTS_HOME;
const savedHome = process.env.HOME;

afterEach(async () => {
  if (savedReactiveAgentsHome === undefined) delete process.env.REACTIVE_AGENTS_HOME;
  else process.env.REACTIVE_AGENTS_HOME = savedReactiveAgentsHome;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("resolveMcpApprovalsPath", () => {
  it("uses REACTIVE_AGENTS_HOME/mcp-approvals when set", () => {
    expect(
      resolveMcpApprovalsPath({
        REACTIVE_AGENTS_HOME: "/custom/ra-home",
        HOME: "/custom/home",
      }),
    ).toBe(join("/custom/ra-home", "mcp-approvals"));
  });

  it("uses HOME/.reactive-agents/mcp-approvals at call time when REACTIVE_AGENTS_HOME is unset or blank", () => {
    expect(resolveMcpApprovalsPath({ HOME: "/custom/home" })).toBe(
      join("/custom/home", ".reactive-agents", "mcp-approvals"),
    );
    expect(resolveMcpApprovalsPath({ REACTIVE_AGENTS_HOME: "  ", HOME: "/custom/home" })).toBe(
      join("/custom/home", ".reactive-agents", "mcp-approvals"),
    );
  });

  it("falls back to DEFAULT_MCP_APPROVALS_PATH when env is empty", () => {
    expect(resolveMcpApprovalsPath({})).toBe(DEFAULT_MCP_APPROVALS_PATH);
  });

  it("preserves public path constant and resolver exports from package barrel", () => {
    expect(typeof DEFAULT_MCP_AUTH_DIR).toBe("string");
    expect(typeof DEFAULT_MCP_APPROVALS_PATH).toBe("string");
    expect(typeof resolveMcpAuthDir).toBe("function");
    expect(typeof resolveMcpApprovalsPath).toBe("function");
  });
});

describe("approval store call-time REACTIVE_AGENTS_HOME isolation", () => {
  it("makeFileApprovalStore() resolves REACTIVE_AGENTS_HOME at call time", async () => {
    const raHomeA = await mkdtemp(join(tmpdir(), "rax-mcp-approvals-a-"));
    const raHomeB = await mkdtemp(join(tmpdir(), "rax-mcp-approvals-b-"));
    dirs.push(raHomeA, raHomeB);

    const store = makeFileApprovalStore();
    const key = buildApprovalKey("docker-hub", "mcp/brave-search");

    process.env.REACTIVE_AGENTS_HOME = raHomeA;
    await Effect.runPromise(store.recordApproval(key, "sha256:aaa"));
    expect(await Effect.runPromise(store.isApproved(key, "sha256:aaa"))).toBe(true);

    const fileA = JSON.parse(await readFile(join(raHomeA, "mcp-approvals"), "utf8")) as Record<
      string,
      { digest: string }
    >;
    expect(fileA[key]?.digest).toBe("sha256:aaa");

    process.env.REACTIVE_AGENTS_HOME = raHomeB;
    expect(await Effect.runPromise(store.isApproved(key, "sha256:aaa"))).toBe(false);
  });

  it("MCPApprovalStoreLive() resolves REACTIVE_AGENTS_HOME at call time", async () => {
    const raHome = await mkdtemp(join(tmpdir(), "rax-mcp-approvals-layer-"));
    dirs.push(raHome);
    process.env.REACTIVE_AGENTS_HOME = raHome;

    const key = buildApprovalKey("docker-hub", "mcp/fetch");
    const approved = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* MCPApprovalStore;
        yield* store.recordApproval(key, "sha256:bbb");
        return yield* store.isApproved(key, "sha256:bbb");
      }).pipe(Effect.provide(MCPApprovalStoreLive())),
    );

    expect(approved).toBe(true);
    const persisted = JSON.parse(
      await readFile(join(raHome, "mcp-approvals"), "utf8"),
    ) as Record<string, { digest: string }>;
    expect(persisted[key]?.digest).toBe("sha256:bbb");
  });

  it("approveMcpImage / isMcpImageApproved default path honors HOME when REACTIVE_AGENTS_HOME is unset", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "rax-mcp-approvals-home-"));
    dirs.push(fakeHome);
    delete process.env.REACTIVE_AGENTS_HOME;
    process.env.HOME = fakeHome;

    await approveMcpImage("docker-hub", "mcp/git", "sha256:ccc");
    expect(await isMcpImageApproved("docker-hub", "mcp/git", "sha256:ccc")).toBe(true);

    const persisted = JSON.parse(
      await readFile(join(fakeHome, ".reactive-agents", "mcp-approvals"), "utf8"),
    ) as Record<string, { digest: string }>;
    expect(persisted[buildApprovalKey("docker-hub", "mcp/git")]?.digest).toBe("sha256:ccc");
  });
});
