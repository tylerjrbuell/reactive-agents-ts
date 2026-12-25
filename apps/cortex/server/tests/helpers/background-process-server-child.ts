/**
 * A real Cortex server in its own process, with one background process started through the server's
 * registry. Prints `PID <n>` for that process, then waits for a signal. `background-shell.test.ts`
 * sends SIGTERM and checks that the background process is gone.
 *
 * argv: <dataDir>
 */
import { join } from "node:path";
import { Effect } from "effect";
import { startCortexServer } from "../../index.js";
import { getBackgroundProcessRegistry } from "../../services/background-process-registry.js";

const dataDir = process.argv[2]!;
await startCortexServer({ port: 0, dataDir, keysDir: join(dataDir, "keys"), openBrowser: false });
const view = getBackgroundProcessRegistry()?.viewFor({ sessionId: "signal-test" });
if (!view) throw new Error("the server has no background process service");
const started = await Effect.runPromise(view.start({ command: "sleep 300", cwd: dataDir }));
console.log(`PID ${started.pid}`);
