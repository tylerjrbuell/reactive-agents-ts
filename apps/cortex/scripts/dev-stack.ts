/**
 * Runs Cortex API + WebSocket server and SvelteKit dev UI (Vite, default 5173)
 * in one process group. Ctrl+C stops both.
 *
 * Vite proxies `/api` and `/ws` to the API (host/port from `CORTEX_PORT`, default 4321).
 * Open the **Vite** URL in the browser, not the API port alone.
 *
 * Used by `apps/cortex` `bun start` (`dev-stack.ts run --live`) and root `bun cortex`.
 *
 * Subcommands `start | stop | status` run a DETACHED stack tracked by pid files instead
 * (`dev-stack-cli.ts`); `stop` kills only pids it recorded. `run --live` is the foreground stack
 * above. A bare invocation (no subcommand) prints usage and exits 2: it used to start a server on
 * :4321 against the live data dir, which an audit did by accident.
 */
const subcommand = process.argv[2];
if (subcommand !== "run") {
  const { runLifecycle } = await import("./dev-stack-cli.js");
  process.exit(await runLifecycle(subcommand ?? "", process.argv.slice(3)));
}
{
  const { foregroundRefusal } = await import("./dev-stack-cli.js");
  const refusal = foregroundRefusal(process.argv.slice(3), process.env);
  if (refusal !== undefined) {
    console.error(refusal);
    process.exit(1);
  }
}

const cortexRoot = new URL("..", import.meta.url).pathname;

function spawnCortex(
  cmd: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): ReturnType<typeof Bun.spawn> {
  return Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdout: "inherit",
    stderr: "inherit",
  });
}

const server = spawnCortex(["bun", "run", "server/index.ts"], cortexRoot, {
  CORTEX_NO_OPEN: "1",
  // The Vite UI (default port 5173) calls the API with its own Origin; the server's request guard
  // accepts a loopback Origin only on its own port and CORTEX_UI_PORT.
  CORTEX_UI_PORT: process.env.CORTEX_UI_PORT ?? "5173",
});

const ui = spawnCortex(["bun", "run", "dev"], `${cortexRoot}/ui`, {});

function shutdown(code = 0): void {
  try {
    server.kill();
  } catch {
    /* already dead */
  }
  try {
    ui.kill();
  } catch {
    /* already dead */
  }
  process.exit(code);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => shutdown(0));
}

const firstExit = Promise.race([
  server.exited.then((c) => ({ proc: "server", code: c })),
  ui.exited.then((c) => ({ proc: "ui", code: c })),
]);

const result = await firstExit;
console.error(`\n◈ dev-stack: ${result.proc} exited (${result.code}). Stopping the other process.\n`);
shutdown(typeof result.code === "number" ? result.code : 1);
