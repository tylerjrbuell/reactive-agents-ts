/**
 * Cortex server test preload: no test can spend money or reach the network by accident.
 *
 * Bun loads the developer's `.env` into `process.env` before tests run, so a suite
 * that builds a real provider (a gateway or chat agent with no `provider: "test"`)
 * would call that provider with a real key. This strips every provider and voice key
 * variable before any test file loads. A test that needs a key sets its own (to a fake)
 * inside the test.
 *
 * Wired by `apps/cortex/bunfig.toml` (the `bun run --cwd apps/cortex test` path). A package
 * bunfig replaces the root one, so this preload also installs what the root preload
 * (`scripts/test-preload.ts`) installs and Cortex tests depend on: key stripping, the
 * status-mode pin, the DNS guard and the MCP token store isolation. A run from the repo root
 * uses the root preload, which strips the same keys (unless `REACTIVE_AGENTS_TEST_LIVE=1`) and
 * installs the same guard and isolation.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installDnsGuard } from "../../../../tools/repo/src/lib/dns-guard.js";
import { installKeysDirIsolation, installMcpAuthIsolation } from "../../../../tools/repo/src/lib/test-home.js";
import { stripSecretEnv } from "./hermetic-env.js";

stripSecretEnv(process.env);
// The root preload's status-mode pin, which a package-level bunfig replaces.
process.env.REACTIVE_AGENTS_DISABLE_STATUS_MODE ??= "true";
// Hermetic DNS, as in the root preload: a lookup of anything but localhost, *.localhost or an
// IP literal fails at once instead of waiting seconds on the system resolver (a made-up `gpu-box`
// took ~4 s and timed out a test). Opt out with REPO_TEST_ALLOW_DNS=1; allow names with
// REPO_TEST_DNS_ALLOW=a,b. Coverage and gaps: tools/repo/src/lib/dns-guard.ts.
try {
  installDnsGuard();
} catch {
  // preloads fail open: tests still run, with real DNS
}
// The root preload's MCP token store isolation: REACTIVE_AGENTS_MCP_AUTH_DIR points at a per-run
// temp dir (removed on exit) unless already set, so no test (the MCP OAuth routes included) reads
// or writes the real ~/.reactive-agents/mcp-auth.
let isolationRoot: string | undefined;
try {
  const mcpDir = installMcpAuthIsolation();
  // The MCP dir sits in a per-PID test root that is reaped by name once the PID is dead.
  if (mcpDir !== undefined) isolationRoot = dirname(mcpDir);
} catch {
  // preloads fail open: tests still run, against the default token store
}
// The root preload's provider key store isolation: REACTIVE_AGENTS_KEYS_DIR (default
// ~/.reactive-agents/keys, where Cortex keeps provider keys since 0.20) points at a per-run temp dir.
try {
  installKeysDirIsolation();
} catch {
  // preloads fail open
}
// The Cortex data dir (REACTIVE_AGENTS_CORTEX_DIR, default ~/.reactive-agents/cortex), read at call
// time: a fresh temp dir unless an outer value is set, so no test opens the developer's desk.
if (!process.env.REACTIVE_AGENTS_CORTEX_DIR?.trim()) {
  try {
    const dir = mkdtempSync(join(isolationRoot ?? tmpdir(), "cortex-data-"));
    process.env.REACTIVE_AGENTS_CORTEX_DIR = dir;
    if (isolationRoot === undefined) process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  } catch {
    // preloads fail open
  }
}
