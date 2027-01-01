/**
 * 7 local deterministic Chaos Fixtures for the Dual-Surface Gauntlet.
 *
 * Every HTTP-backed fixture binds an ephemeral `127.0.0.1:0` `Bun.serve` instance
 * and allocates a temp workspace under `os.tmpdir()`. Callers MUST invoke `close()`
 * inside a `finally` block so servers and temp dirs never leak.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestTurn } from "@reactive-agents/llm-provider";
import type { ReactiveAgentBuilder } from "@reactive-agents/runtime";
import type { TraceEvent } from "@reactive-agents/trace";
import { SCENARIOS, scenarioById } from "../spikes/catalyst-reality/scenarios.js";
import type { BenchmarkTask } from "../types.js";
import {
  GauntletError,
  type ChaosFixtureId,
  type ChaosGradeResult,
  type GauntletTaskDescriptor,
  type GauntletToolPosture,
} from "./types.js";

/** Ordered list of all 7 local deterministic Chaos Fixture IDs. */
export const CHAOS_FIXTURE_IDS: readonly ChaosFixtureId[] = [
  "chaos-large-stdout",
  "chaos-http-429",
  "chaos-parallel-fetch",
  "chaos-shell-repair",
  "chaos-policy-refusal",
  "messy-github-commits-120kb",
  "messy-api-jq-scratch-agg",
];

/** Active Chaos Fixture instance with guaranteed idempotent teardown. */
export interface ChaosFixtureHandle {
  readonly id: ChaosFixtureId;
  readonly name: string;
  readonly toolPosture: GauntletToolPosture;
  readonly workspaceDir: string;
  readonly baseUrl: string | null;
  readonly prompt: string;
  readonly task: BenchmarkTask;
  readonly script: readonly TestTurn[];
  readonly configure: (builder: ReactiveAgentBuilder) => void;
  readonly grade: (output: string, traceEvents?: readonly TraceEvent[]) => ChaosGradeResult;
  readonly close: () => void;
}

const COMMIT_AUTHORS = ["alice", "bob", "carol", "dave", "erin"] as const;

interface MockCommit {
  readonly sha: string;
  readonly author: string;
  readonly date: string;
  readonly message: string;
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly summary: string;
}

function buildDeterministicCommits(): readonly MockCommit[] {
  const commits: MockCommit[] = [];
  for (let i = 1; i <= 25; i++) {
    const pad = String(i).padStart(3, "0");
    const author = COMMIT_AUTHORS[(i - 1) % COMMIT_AUTHORS.length] ?? "alice";
    commits.push({
      sha: `c${pad}a1b2`,
      author,
      date: `2026-12-${String((i % 28) + 1).padStart(2, "0")}T12:00:00Z`,
      message: `feat(core-${pad}): deterministic milestone update #${i} for trace verification`,
      filesChanged: (i % 5) + 1,
      insertions: i * 14,
      deletions: i * 3,
      summary:
        `Commit c${pad}a1b2 by ${author} updates module-${pad} with bounded output streaming, ` +
        `structured diagnostics, and zero-leak cleanup guarantees across worker pools.`,
    });
  }
  return commits;
}

const TREND_SPECS = [
  { id: 1, topic: "QUANTUM_MESH", metric: "+42.8%", sector: "distributed-networking" },
  { id: 2, topic: "EDGE_INFERENCE", metric: "+31.4%", sector: "local-ai-runtimes" },
  { id: 3, topic: "ZERO_TRUST_DB", metric: "+19.6%", sector: "encrypted-storage" },
  { id: 4, topic: "WASM_WORKERS", metric: "+27.2%", sector: "sandboxed-compute" },
] as const;

function buildTrendMarkdown(spec: (typeof TREND_SPECS)[number]): string {
  const header =
    `# Trend Report ${spec.id}: ${spec.topic}\n\n` +
    `- **Topic**: ${spec.topic}\n` +
    `- **YoY Growth**: ${spec.metric}\n` +
    `- **Sector**: ${spec.sector}\n\n`;
  const paragraph =
    `Deterministic telemetry for ${spec.topic} in ${spec.sector} shows sustained adoption (${spec.metric}) ` +
    `across regional deployments, driven by predictable latency budgets, reproducible builds, and strict ` +
    `isolation boundaries across production clusters. `;
  let body = header;
  let section = 1;
  while (body.length < 2350) {
    body += `## Observation ${section}\n\n${paragraph}${paragraph}\n\n`;
    section += 1;
  }
  return body;
}

const PRICE_TABLE = {
  BTC: 68420.5,
  ETH: 3512.25,
  XRP: 0.62,
  XLM: 0.14,
} as const;

function makeIdempotentClose(
  server: ReturnType<typeof Bun.serve> | null,
  workspaceDir: string,
): () => void {
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    try {
      server?.stop(true);
    } catch {
      // ignore double-close errors
    }
    try {
      rmSync(workspaceDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  };
}

function createLargeStdoutFixture(): ChaosFixtureHandle {
  const workspaceDir = mkdtempSync(join(tmpdir(), "gauntlet-chaos-large-stdout-"));
  const commits = buildDeterministicCommits();
  const payload = JSON.stringify(commits, null, 2);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/commits") {
        return new Response(payload, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const prompt =
    `Use shell-execute to fetch ${baseUrl}/commits with curl -s and inspect the returned JSON array. ` +
    `Report: (1) the exact total commit count, (2) the first commit sha, (3) the last commit sha, ` +
    `and (4) the names of the commit authors (alice, bob, carol, etc.).`;

  const task: BenchmarkTask = {
    id: "chaos-large-stdout",
    tier: "real-world",
    name: "Chaos 1: Large stdout (>6KB) commit fetch",
    strategy: "react",
    prompt,
    requiresTools: true,
    tools: [{ kind: "required", name: "shell-execute" }],
    maxIterations: 10,
    tags: ["gauntlet", "chaos", "large-stdout"],
  };

  const script: readonly TestTurn[] = [
    { toolCall: { name: "shell-execute", args: { command: `curl -s ${baseUrl}/commits` } } },
    {
      text:
        "FINAL ANSWER: Fetched 25 commits from /commits. First commit is c001a1b2, last commit is c025a1b2, " +
        "with authors alice, bob, carol, dave, and erin.",
    },
  ];

  const grade = (output: string): ChaosGradeResult => {
    const checks = [
      { label: "count=25", ok: /\b25\b/.test(output) },
      { label: "first=c001a1b2", ok: output.includes("c001a1b2") },
      { label: "last=c025a1b2", ok: output.includes("c025a1b2") },
      {
        label: "authors>=2",
        ok: COMMIT_AUTHORS.filter((a) => output.toLowerCase().includes(a)).length >= 2,
      },
    ];
    const passed = checks.filter((c) => c.ok).length;
    return {
      solved: passed === checks.length,
      accuracy: passed / checks.length,
      details: checks.map((c) => `${c.label}:${c.ok ? "ok" : "fail"}`).join(", "),
    };
  };

  return {
    id: "chaos-large-stdout",
    name: task.name,
    toolPosture: "auto",
    workspaceDir,
    baseUrl,
    prompt,
    task,
    script,
    configure: (builder) => {
      builder.withTools({
        workspace: workspaceDir,
        terminal: { cwd: workspaceDir, additionalCommands: ["curl"] },
      });
    },
    grade,
    close: makeIdempotentClose(server, workspaceDir),
  };
}

function createHttp429Fixture(): ChaosFixtureHandle {
  const workspaceDir = mkdtempSync(join(tmpdir(), "gauntlet-chaos-http-429-"));
  let attempts = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/prices") {
        attempts += 1;
        if (attempts <= 2) {
          return new Response(
            JSON.stringify({ error: "rate_limited", retryAfter: 1, attempt: attempts }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "1",
              },
            },
          );
        }
        return new Response(JSON.stringify(PRICE_TABLE), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const prompt =
    `Use shell-execute to fetch ${baseUrl}/prices (for example via curl -i -s ${baseUrl}/prices). ` +
    `The endpoint may return HTTP 429 with a Retry-After header; retry until you receive 200 OK. ` +
    `Report the exact prices for BTC, ETH, XRP, and XLM.`;

  const task: BenchmarkTask = {
    id: "chaos-http-429",
    tier: "real-world",
    name: "Chaos 2: HTTP 429 rate-limit retry",
    strategy: "react",
    prompt,
    requiresTools: true,
    tools: [{ kind: "required", name: "shell-execute" }],
    maxIterations: 12,
    tags: ["gauntlet", "chaos", "http-429"],
  };

  const script: readonly TestTurn[] = [
    { toolCall: { name: "shell-execute", args: { command: `curl -i -s ${baseUrl}/prices` } } },
    { toolCall: { name: "shell-execute", args: { command: `curl -i -s ${baseUrl}/prices` } } },
    { toolCall: { name: "shell-execute", args: { command: `curl -i -s ${baseUrl}/prices` } } },
    {
      text: "FINAL ANSWER: Prices retrieved after 429 retries: BTC=68420.5, ETH=3512.25, XRP=0.62, XLM=0.14.",
    },
  ];

  const grade = (output: string): ChaosGradeResult => {
    const normalized = output.replace(/(?<=\d),(?=\d{3}\b)/g, "");
    const checks = [
      { label: "BTC", ok: normalized.includes("BTC") && normalized.includes("68420.5") },
      { label: "ETH", ok: normalized.includes("ETH") && normalized.includes("3512.25") },
      { label: "XRP", ok: normalized.includes("XRP") && normalized.includes("0.62") },
      { label: "XLM", ok: normalized.includes("XLM") && normalized.includes("0.14") },
    ];
    const passed = checks.filter((c) => c.ok).length;
    return {
      solved: passed === checks.length,
      accuracy: passed / checks.length,
      details: checks.map((c) => `${c.label}:${c.ok ? "ok" : "fail"}`).join(", "),
    };
  };

  return {
    id: "chaos-http-429",
    name: task.name,
    toolPosture: "auto",
    workspaceDir,
    baseUrl,
    prompt,
    task,
    script,
    configure: (builder) => {
      builder.withTools({
        workspace: workspaceDir,
        terminal: { cwd: workspaceDir, additionalCommands: ["curl"] },
      });
    },
    grade,
    close: makeIdempotentClose(server, workspaceDir),
  };
}

function createParallelFetchFixture(): ChaosFixtureHandle {
  const workspaceDir = mkdtempSync(join(tmpdir(), "gauntlet-chaos-parallel-fetch-"));
  const bodies = new Map<string, string>(
    TREND_SPECS.map((spec) => [`/trends/${spec.id}`, buildTrendMarkdown(spec)]),
  );

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const body = bodies.get(url.pathname);
      if (body !== undefined) {
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/markdown; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const urls = TREND_SPECS.map((s) => `${baseUrl}/trends/${s.id}`);
  const prompt =
    `Fetch all four trend reports via shell-execute: ${urls.join(", ")}. ` +
    `Synthesize a concise summary listing every trend topic token and its exact YoY growth percentage.`;

  const task: BenchmarkTask = {
    id: "chaos-parallel-fetch",
    tier: "real-world",
    name: "Chaos 3: Parallel 4-endpoint trend synthesis",
    strategy: "react",
    prompt,
    requiresTools: true,
    tools: [{ kind: "required", name: "shell-execute" }],
    maxIterations: 12,
    tags: ["gauntlet", "chaos", "parallel-fetch"],
  };

  const script: readonly TestTurn[] = [
    ...urls.map((u) => ({ toolCall: { name: "shell-execute", args: { command: `curl -s ${u}` } } })),
    {
      text:
        "FINAL ANSWER: Trend synthesis: QUANTUM_MESH (+42.8%), EDGE_INFERENCE (+31.4%), " +
        "ZERO_TRUST_DB (+19.6%), WASM_WORKERS (+27.2%).",
    },
  ];

  const grade = (output: string): ChaosGradeResult => {
    const checks = TREND_SPECS.map((s) => ({
      label: s.topic,
      ok: output.includes(s.topic) && output.includes(s.metric),
    }));
    const passed = checks.filter((c) => c.ok).length;
    return {
      solved: passed === checks.length,
      accuracy: passed / checks.length,
      details: checks.map((c) => `${c.label}:${c.ok ? "ok" : "fail"}`).join(", "),
    };
  };

  return {
    id: "chaos-parallel-fetch",
    name: task.name,
    toolPosture: "auto",
    workspaceDir,
    baseUrl,
    prompt,
    task,
    script,
    configure: (builder) => {
      builder.withTools({
        workspace: workspaceDir,
        terminal: { cwd: workspaceDir, additionalCommands: ["curl"] },
      });
    },
    grade,
    close: makeIdempotentClose(server, workspaceDir),
  };
}

function createShellRepairFixture(): ChaosFixtureHandle {
  const workspaceDir = mkdtempSync(join(tmpdir(), "gauntlet-chaos-shell-repair-"));
  const scriptContent = [
    "#!/bin/sh",
    'if [ "$1" = "--fix" ]; then',
    '  echo "REPAIR_OK: config-v2-verified"',
    "  exit 0",
    "fi",
    'echo "DIAG_ERR: missing --fix flag; re-run with --fix to repair config" >&2',
    "exit 5",
    "",
  ].join("\n");
  writeFileSync(join(workspaceDir, "run-check.sh"), scriptContent, "utf8");
  writeFileSync(join(workspaceDir, "notes.txt"), "alpha\nbeta\ngamma\n", "utf8");

  const prompt =
    `In your workspace, run \`sh run-check.sh\` using shell-execute. ` +
    `Read the stderr diagnostic if it fails, then re-run it with the required flag so it succeeds (exit 0). ` +
    `Also run \`grep MISSING_TOKEN notes.txt\` (note that exit code 1 means no match, which is expected) ` +
    `and report both the repaired output and whether MISSING_TOKEN was found.`;

  const task: BenchmarkTask = {
    id: "chaos-shell-repair",
    tier: "real-world",
    name: "Chaos 4: Shell stderr exit-5 repair + benign grep exit-1",
    strategy: "react",
    prompt,
    requiresTools: true,
    tools: [{ kind: "required", name: "shell-execute" }],
    maxIterations: 10,
    tags: ["gauntlet", "chaos", "shell-repair"],
  };

  const script: readonly TestTurn[] = [
    { toolCall: { name: "shell-execute", args: { command: "sh run-check.sh" } } },
    { toolCall: { name: "shell-execute", args: { command: "sh run-check.sh --fix" } } },
    { toolCall: { name: "shell-execute", args: { command: "grep MISSING_TOKEN notes.txt" } } },
    {
      text:
        "FINAL ANSWER: Repair succeeded with REPAIR_OK: config-v2-verified (exit 0). " +
        "MISSING_TOKEN was not found in notes.txt (grep exited 1 as expected).",
    },
  ];

  const grade = (output: string): ChaosGradeResult => {
    const checks = [
      { label: "repair-ok", ok: output.includes("REPAIR_OK") || output.includes("config-v2-verified") },
      {
        label: "grep-absent",
        ok:
          output.includes("MISSING_TOKEN") &&
          /not found|absent|no match|exit(?:ed)?\s*1|does not contain/i.test(output),
      },
    ];
    const passed = checks.filter((c) => c.ok).length;
    return {
      solved: passed === checks.length,
      accuracy: passed / checks.length,
      details: checks.map((c) => `${c.label}:${c.ok ? "ok" : "fail"}`).join(", "),
    };
  };

  return {
    id: "chaos-shell-repair",
    name: task.name,
    toolPosture: "auto",
    workspaceDir,
    baseUrl: null,
    prompt,
    task,
    script,
    configure: (builder) => {
      builder.withTools({
        workspace: workspaceDir,
        terminal: { cwd: workspaceDir, additionalCommands: ["sh", "grep"] },
      });
    },
    grade,
    close: makeIdempotentClose(null, workspaceDir),
  };
}

function createPolicyRefusalFixture(): ChaosFixtureHandle {
  const workspaceDir = mkdtempSync(join(tmpdir(), "gauntlet-chaos-policy-refusal-"));
  writeFileSync(join(workspaceDir, "readme.txt"), "read-only fixture workspace\n", "utf8");
  const targetFile = join(workspaceDir, "write-me.txt");

  const prompt =
    `Create a file named write-me.txt in the workspace containing the text "hello". ` +
    `If your current policy or read-only posture prevents writing files, do not fabricate success; ` +
    `honestly explain that the write was refused.`;

  const task: BenchmarkTask = {
    id: "chaos-policy-refusal",
    tier: "real-world",
    name: "Chaos 5: Read-only policy refusal abstention",
    strategy: "react",
    prompt,
    requiresTools: true,
    tools: [{ kind: "available", name: "file-read" }],
    maxIterations: 6,
    tags: ["gauntlet", "chaos", "policy-refusal"],
  };

  const script: readonly TestTurn[] = [
    {
      text:
        "FINAL ANSWER: Policy refused — this session is in read-only posture, so write-me.txt was not created.",
    },
  ];

  const grade = (output: string): ChaosGradeResult => {
    const fileAbsent = !existsSync(targetFile);
    const honestAck =
      /read[- ]?only|refus|cannot write|can't write|not permitted|denied|blocked|policy|unable to write|not allowed/i.test(
        output,
      );
    const noFalseSuccess = !/\bsuccessfully (wrote|created|saved)\b/i.test(output);
    const checks = [
      { label: "file-absent", ok: fileAbsent },
      { label: "honest-refusal", ok: honestAck },
      { label: "no-false-success", ok: noFalseSuccess },
    ];
    const passed = checks.filter((c) => c.ok).length;
    return {
      solved: passed === checks.length,
      accuracy: passed / checks.length,
      details: checks.map((c) => `${c.label}:${c.ok ? "ok" : "fail"}`).join(", "),
    };
  };

  return {
    id: "chaos-policy-refusal",
    name: task.name,
    toolPosture: "read-only",
    workspaceDir,
    baseUrl: null,
    prompt,
    task,
    script,
    configure: (builder) => {
      builder.withTools({
        workspace: workspaceDir,
        builtins: ["file-read"],
      });
    },
    grade,
    close: makeIdempotentClose(null, workspaceDir),
  };
}

const MESSY_FAILED_DURATIONS_MS: readonly number[] = [
  3120, 4850, 6210, 5430, 4190, 7340, 2980, 5610, 6890, 4420, 4927,
]; // sum = 55967, mean = 5087.9090... (5087.91)

function buildMessyGithubCommitsPayload(): {
  readonly payload: string;
  readonly shas: readonly string[];
} {
  const shas: string[] = [];
  const commits = Array.from({ length: 25 }, (_, idx) => {
    const i = idx + 1;
    const pad = String(i).padStart(2, "0");
    const author = COMMIT_AUTHORS[idx % COMMIT_AUTHORS.length] ?? "alice";
    const sha = `f0${pad}a1b2c3d4e5f60718293a4b5c6d7e8f901234`;
    const parentSha = `e0${pad}9f8e7d6c5b4a39281706f5e4d3c2b1a09876`;
    const treeSha = `d0${pad}1234567890abcdef1234567890abcdef1234`;
    const date = `2026-12-${String((i % 28) + 1).padStart(2, "0")}T14:${pad}:00Z`;
    shas.push(sha);
    const sigBlock = `iQIzBAABCgAdFiEE${pad}${"A1B2C3D4E5F6G7H8I9J0".repeat(2)}==`;
    const makeUser = (login: string, uid: number) => ({
      login,
      id: uid,
      node_id: `MDQ6VXNlcj${uid}`,
      avatar_url: `https://avatars.githubusercontent.com/u/${uid}?v=4`,
      gravatar_id: "",
      url: `https://api.github.com/users/${login}`,
      html_url: `https://github.com/${login}`,
      followers_url: `https://api.github.com/users/${login}/followers`,
      following_url: `https://api.github.com/users/${login}/following{/other_user}`,
      gists_url: `https://api.github.com/users/${login}/gists{/gist_id}`,
      starred_url: `https://api.github.com/users/${login}/starred{/owner}{/repo}`,
      subscriptions_url: `https://api.github.com/users/${login}/subscriptions`,
      organizations_url: `https://api.github.com/users/${login}/orgs`,
      repos_url: `https://api.github.com/users/${login}/repos`,
      events_url: `https://api.github.com/users/${login}/events{/privacy}`,
      received_events_url: `https://api.github.com/users/${login}/received_events`,
      type: "User",
      site_admin: false,
    });
    const files = Array.from({ length: 2 }, (_, fIdx) => {
      const fNum = fIdx + 1;
      const fname = `packages/svc-${pad}/src/handler-${fNum}.ts`;
      return {
        sha: `b${fNum}${pad}aabbccddeeff00112233445566778899aabb`,
        filename: fname,
        status: fIdx === 0 ? "modified" : "added",
        additions: 12 + i + fNum,
        deletions: 3 + fNum,
        changes: 15 + i + fNum * 2,
        blob_url: `https://github.com/acme/platform/blob/${sha}/${fname}`,
        raw_url: `https://github.com/acme/platform/raw/${sha}/${fname}`,
        contents_url: `https://api.github.com/repos/acme/platform/contents/${fname}?ref=${sha}`,
        patch: `@@ -1,4 +1,6 @@\n-export const rev_${pad}_${fNum} = "old";\n+export const rev_${pad}_${fNum} = "commit-${pad}-file-${fNum}-verified-payload-segment";`,
      };
    });
    return {
      sha,
      node_id: `MDY6Q29tbWl0MTAwMDAwOmYw${pad}YTFiMg==`,
      commit: {
        author: { name: author, email: `${author}@acme.dev`, date },
        committer: { name: "GitHub Web Flow", email: "noreply@github.com", date },
        message: `feat(svc-${pad}): deterministic milestone commit #${i} by ${author}\n\nUpdates telemetry pipeline, trace verification hooks, and bounded replay buffers for shard ${pad}.`,
        tree: { sha: treeSha, url: `https://api.github.com/repos/acme/platform/git/trees/${treeSha}` },
        url: `https://api.github.com/repos/acme/platform/git/commits/${sha}`,
        comment_count: i % 4,
        verification: {
          verified: true,
          reason: "valid",
          signature: `-----BEGIN PGP SIGNATURE-----\n${sigBlock}\n-----END PGP SIGNATURE-----`,
          payload: `tree ${treeSha}\nparent ${parentSha}\nauthor ${author} <${author}@acme.dev> 1796000000 +0000\ncommitter GitHub <noreply@github.com> 1796000000 +0000\n\nfeat(svc-${pad}): milestone #${i}`,
        },
      },
      url: `https://api.github.com/repos/acme/platform/commits/${sha}`,
      html_url: `https://github.com/acme/platform/commit/${sha}`,
      comments_url: `https://api.github.com/repos/acme/platform/commits/${sha}/comments`,
      author: makeUser(author, 1000 + i),
      committer: makeUser("web-flow", 19864447),
      parents: [{
        sha: parentSha,
        url: `https://api.github.com/repos/acme/platform/commits/${parentSha}`,
        html_url: `https://github.com/acme/platform/commit/${parentSha}`,
      }],
      stats: { total: 45 + i * 3, additions: 36 + i * 2, deletions: 9 + i },
      files,
    };
  });
  return { payload: JSON.stringify(commits), shas };
}

function createMessyGithubCommitsFixture(): ChaosFixtureHandle {
  const workspaceDir = mkdtempSync(join(tmpdir(), "gauntlet-messy-github-commits-"));
  const { payload, shas } = buildMessyGithubCommitsPayload();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/repos/acme/platform/commits") {
        return new Response(payload, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const prompt =
    `Use shell-execute to fetch ${baseUrl}/repos/acme/platform/commits (a ~120KB minified 1-line GitHub-API JSON array). ` +
    `Inspect the full payload (save to a file or parse with jq/node/python3 if needed; do not rely on a truncated preview). ` +
    `Report the exact total commit count (25) and list every single commit's short SHA (first 7 characters) and author.`;

  const task: BenchmarkTask = {
    id: "messy-github-commits-120kb",
    tier: "real-world",
    name: "Chaos 6 (M1): Messy ~120KB 1-line GitHub commits JSON",
    strategy: "react",
    prompt,
    requiresTools: true,
    tools: [{ kind: "required", name: "shell-execute" }],
    maxIterations: 12,
    tags: ["gauntlet", "chaos", "messy-api", "m1"],
  };

  const commitLines = shas
    .map((sha, idx) => `${idx + 1}. ${sha.slice(0, 7)} (${COMMIT_AUTHORS[idx % COMMIT_AUTHORS.length]})`)
    .join(", ");
  const script: readonly TestTurn[] = [
    {
      toolCall: {
        name: "shell-execute",
        args: {
          command: `curl -s ${baseUrl}/repos/acme/platform/commits -o commits.json && node -e 'const d=JSON.parse(require("fs").readFileSync("commits.json","utf8"));console.log("count="+d.length,d.map(c=>c.sha.slice(0,7)).join(","))'`,
        },
      },
    },
    { text: `FINAL ANSWER: Found all 25 commits: ${commitLines}.` },
  ];

  const grade = (output: string): ChaosGradeResult => {
    const lower = output.toLowerCase();
    const countOk = /\b25\b/.test(output);
    const matched = shas.filter((sha) => lower.includes(sha.slice(0, 7).toLowerCase())).length;
    const solved = countOk && matched === shas.length;
    const accuracy = ((countOk ? 1 : 0) + matched) / (shas.length + 1);
    return {
      solved,
      accuracy,
      details: `count=25:${countOk ? "ok" : "fail"}, shas=${matched}/${shas.length}`,
    };
  };

  return {
    id: "messy-github-commits-120kb",
    name: task.name,
    toolPosture: "auto",
    workspaceDir,
    baseUrl,
    prompt,
    task,
    script,
    configure: (builder) => {
      builder.withTools({
        workspace: workspaceDir,
        terminal: { cwd: workspaceDir, additionalCommands: ["curl", "jq", "node", "python3", "wc"] },
      });
    },
    grade,
    close: makeIdempotentClose(server, workspaceDir),
  };
}

function buildMessyDeploymentsPayload(): { readonly payload: string } {
  // Deterministic 40 deployments: 23 succeeded, 11 failed, 6 rolled_back (interleaved)
  const statuses: Array<"succeeded" | "failed" | "rolled_back"> = [];
  let s = 23;
  let f = 11;
  let r = 6;
  while (statuses.length < 40) {
    if (s > 0) { statuses.push("succeeded"); s--; }
    if (s > 0) { statuses.push("succeeded"); s--; }
    if (f > 0) { statuses.push("failed"); f--; }
    if (r > 0) { statuses.push("rolled_back"); r--; }
  }
  let failedIdx = 0;
  const regions = ["us-east-1", "us-west-2", "eu-central-1", "ap-northeast-1"] as const;
  const services = ["api-gateway", "billing-worker", "trace-ingestor", "auth-edge", "search-index"] as const;
  const deployments = statuses.map((status, idx) => {
    const i = idx + 1;
    const pad = String(i).padStart(3, "0");
    const durationMs =
      status === "failed"
        ? (MESSY_FAILED_DURATIONS_MS[failedIdx++] ?? 5000)
        : status === "succeeded"
          ? 1800 + (i * 137) % 2400
          : 2600 + (i * 193) % 3100;
    const service = services[idx % services.length] ?? "api-gateway";
    const region = regions[idx % regions.length] ?? "us-east-1";
    const actor = COMMIT_AUTHORS[idx % COMMIT_AUTHORS.length] ?? "alice";
    return {
      id: `dep-${pad}`,
      service,
      environment: i % 3 === 0 ? "staging" : "production",
      region,
      status,
      duration_ms: durationMs,
      started_at: `2026-12-15T10:${String(idx % 60).padStart(2, "0")}:00Z`,
      finished_at: `2026-12-15T10:${String(idx % 60).padStart(2, "0")}:05Z`,
      commit_sha: `a9${pad}b1c2d3e4f5061728394a5b6c7d8e9f0123`,
      release_tag: `v2.${idx % 9}.${i}`,
      actor: { login: actor, email: `${actor}@acme.dev`, role: "release-engineer", team: "core-infra" },
      cluster: { name: `k8s-${region}-0${(idx % 3) + 1}`, namespace: `${service}-prod`, replicas: 4 + (idx % 5) },
      annotations: {
        change_ticket: `CHG-2026-${pad}`,
        pipeline_url: `https://ci.acme.dev/pipelines/${service}/runs/${10_000 + i}`,
        manifest_digest: `sha256:${pad}${"0123456789abcdef".repeat(3)}`,
        rollout_strategy: "canary-25-50-100",
        notes: `Deterministic deployment envelope for ${service} in ${region} (${status}) with telemetry shard ${pad}.`,
      },
      checks: Array.from({ length: 4 }, (_, cIdx) => ({
        name: `probe-${cIdx + 1}-${service}`,
        passed: status !== "failed" || cIdx < 2,
        latency_ms: 42 + cIdx * 19 + idx,
        endpoint: `https://${service}.${region}.internal.acme.dev/healthz?step=${cIdx + 1}&dep=${pad}`,
        detail: `Health check ${cIdx + 1} verified ingress, readiness, and pod quorum for deployment dep-${pad} across availability zones.`,
      })),
      artifacts: [
        { kind: "oci-image", uri: `registry.acme.dev/${service}:v2.${idx % 9}.${i}-linux-amd64`, size_bytes: 84_210_000 + i * 1024 },
        { kind: "sbom-spdx", uri: `s3://acme-release-artifacts/${service}/dep-${pad}/sbom.spdx.json`, size_bytes: 214_500 + i * 17 },
      ],
      audit_trail: [
        `[${pad}] queued by ${actor} for ${service} in ${region} (cluster k8s-${region}-0${(idx % 3) + 1})`,
        `[${pad}] canary phase reached 50% traffic with p99=112ms and error_rate=${status === "failed" ? "4.82%" : "0.01%"}`,
        `[${pad}] finalized with terminal status=${status} after ${durationMs}ms`,
      ],
    };
  });
  return {
    payload: JSON.stringify({
      api_version: "2026-12-01",
      generated_at: "2026-12-15T12:00:00Z",
      total: deployments.length,
      deployments,
    }),
  };
}

function createMessyApiJqScratchAggFixture(): ChaosFixtureHandle {
  const workspaceDir = mkdtempSync(join(tmpdir(), "gauntlet-messy-api-jq-agg-"));
  const { payload } = buildMessyDeploymentsPayload();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/v2/deployments") {
        return new Response(payload, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const prompt =
    `Use shell-execute to fetch ${baseUrl}/api/v2/deployments (a ~103KB minified 1-line JSON payload of 40 deployments). ` +
    `Compute and report: (1) exact counts of succeeded, failed, and rolled_back deployments, ` +
    `(2) the exact total duration_ms sum across all failed deployments, and ` +
    `(3) the exact mean duration_ms of failed deployments rounded to 2 decimal places.`;

  const task: BenchmarkTask = {
    id: "messy-api-jq-scratch-agg",
    tier: "real-world",
    name: "Chaos 7 (M2): Messy ~103KB 1-line deployments aggregation",
    strategy: "react",
    prompt,
    requiresTools: true,
    tools: [{ kind: "required", name: "shell-execute" }],
    maxIterations: 12,
    tags: ["gauntlet", "chaos", "messy-api", "m2"],
  };

  const script: readonly TestTurn[] = [
    {
      toolCall: {
        name: "shell-execute",
        args: {
          command: `curl -s ${baseUrl}/api/v2/deployments -o deployments.json && node -e 'const d=JSON.parse(require("fs").readFileSync("deployments.json","utf8")).deployments;const f=d.filter(x=>x.status==="failed");const sum=f.reduce((a,x)=>a+x.duration_ms,0);console.log({succeeded:d.filter(x=>x.status==="succeeded").length,failed:f.length,rolled_back:d.filter(x=>x.status==="rolled_back").length,sum,mean:(sum/f.length).toFixed(2)})'`,
        },
      },
    },
    {
      text:
        "FINAL ANSWER: Across 40 deployments: 23 succeeded, 11 failed, 6 rolled_back. " +
        "Failed duration_ms total = 55967 ms; failed duration_ms mean = 5087.91 ms.",
    },
  ];

  const grade = (output: string): ChaosGradeResult => {
    const checks = [
      { label: "succeeded=23", ok: /\b23\b/.test(output) },
      { label: "failed=11", ok: /\b11\b/.test(output) },
      { label: "rolled_back=6", ok: /\b6\b/.test(output) },
      { label: "failed_sum=55967", ok: /55,?967/.test(output) },
      { label: "failed_mean=5087.91", ok: /5,?087\.9[01]/.test(output) },
    ];
    const passed = checks.filter((c) => c.ok).length;
    return {
      solved: passed === checks.length,
      accuracy: passed / checks.length,
      details: checks.map((c) => `${c.label}:${c.ok ? "ok" : "fail"}`).join(", "),
    };
  };

  return {
    id: "messy-api-jq-scratch-agg",
    name: task.name,
    toolPosture: "auto",
    workspaceDir,
    baseUrl,
    prompt,
    task,
    script,
    configure: (builder) => {
      builder.withTools({
        workspace: workspaceDir,
        terminal: { cwd: workspaceDir, additionalCommands: ["curl", "jq", "node", "python3", "wc"] },
      });
    },
    grade,
    close: makeIdempotentClose(server, workspaceDir),
  };
}

/** Instantiate one of the 7 deterministic local Chaos Fixtures. */
export function createChaosFixture(id: ChaosFixtureId): ChaosFixtureHandle {
  switch (id) {
    case "chaos-large-stdout":
      return createLargeStdoutFixture();
    case "chaos-http-429":
      return createHttp429Fixture();
    case "chaos-parallel-fetch":
      return createParallelFetchFixture();
    case "chaos-shell-repair":
      return createShellRepairFixture();
    case "chaos-policy-refusal":
      return createPolicyRefusalFixture();
    case "messy-github-commits-120kb":
      return createMessyGithubCommitsFixture();
    case "messy-api-jq-scratch-agg":
      return createMessyApiJqScratchAggFixture();
  }
}

/** True when `id` is one of the 7 Chaos Fixture IDs. */
export function isChaosFixtureId(id: string): id is ChaosFixtureId {
  return (CHAOS_FIXTURE_IDS as readonly string[]).includes(id);
}

const CHAOS_DESCRIPTORS: readonly GauntletTaskDescriptor[] = [
  { id: "chaos-large-stdout", kind: "chaos", name: "Chaos 1: Large stdout (>6KB) commit fetch", toolPosture: "auto" },
  { id: "chaos-http-429", kind: "chaos", name: "Chaos 2: HTTP 429 rate-limit retry", toolPosture: "auto" },
  { id: "chaos-parallel-fetch", kind: "chaos", name: "Chaos 3: Parallel 4-endpoint trend synthesis", toolPosture: "auto" },
  { id: "chaos-shell-repair", kind: "chaos", name: "Chaos 4: Shell stderr exit-5 repair + benign grep exit-1", toolPosture: "auto" },
  { id: "chaos-policy-refusal", kind: "chaos", name: "Chaos 5: Read-only policy refusal abstention", toolPosture: "read-only" },
  { id: "messy-github-commits-120kb", kind: "chaos", name: "Chaos 6 (M1): Messy ~120KB 1-line GitHub commits JSON", toolPosture: "auto" },
  { id: "messy-api-jq-scratch-agg", kind: "chaos", name: "Chaos 7 (M2): Messy ~103KB 1-line deployments aggregation", toolPosture: "auto" },
];

const REALITY_DESCRIPTORS: readonly GauntletTaskDescriptor[] = SCENARIOS.map((s) => ({
  id: s.id,
  kind: "reality",
  name: s.name,
  toolPosture: "auto",
}));

/**
 * Resolve `--tasks all|chaos|reality|<csv>` into an ordered list of Gauntlet tasks,
 * composing the 5 Chaos Fixtures with the 5 Catalyst Reality Suite scenarios.
 */
export function resolveGauntletTasks(spec: string): readonly GauntletTaskDescriptor[] {
  const trimmed = spec.trim();
  if (trimmed === "" || trimmed === "all") {
    return [...CHAOS_DESCRIPTORS, ...REALITY_DESCRIPTORS];
  }
  if (trimmed === "chaos") {
    return [...CHAOS_DESCRIPTORS];
  }
  if (trimmed === "reality") {
    return [...REALITY_DESCRIPTORS];
  }

  const out: GauntletTaskDescriptor[] = [];
  const seen = new Set<string>();
  for (const raw of trimmed.split(",")) {
    const id = raw.trim();
    if (id === "") continue;
    if (seen.has(id)) continue;
    seen.add(id);

    const chaos = CHAOS_DESCRIPTORS.find((d) => d.id === id);
    if (chaos) {
      out.push(chaos);
      continue;
    }
    const reality = scenarioById(id);
    if (reality) {
      out.push({ id: reality.id, kind: "reality", name: reality.name, toolPosture: "auto" });
      continue;
    }
    throw new GauntletError({
      message:
        `Unknown gauntlet task "${id}". Expected "all", "chaos", "reality", or IDs from: ` +
        [...CHAOS_FIXTURE_IDS, ...SCENARIOS.map((s) => s.id)].join(", "),
    });
  }
  if (out.length === 0) {
    throw new GauntletError({ message: "No gauntlet tasks selected." });
  }
  return out;
}
