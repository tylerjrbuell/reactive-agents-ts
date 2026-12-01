import { Effect, Logger } from "effect";

/**
 * stderr-log.ts — run a provider-layer log fact outside any caller runtime
 * without touching stdout.
 *
 * A few provider facts (`tool-schema-repaired`, the Ollama stream path's
 * `content-part-degraded`) are emitted from synchronous code that has no
 * caller fiber, so they run on Effect's default runtime. Effect's default
 * logger writes logfmt through `console.log`, which lands on stdout and
 * corrupts piped output and stdio protocols (MCP stdio serve). This keeps the
 * same logfmt record and level, rendered on stderr instead (the pattern the
 * runtime uses for `serveRunErrorLogger`).
 *
 * Facts emitted inside a caller's Effect pipeline (`yield* emit...`) do not
 * need this: they follow whatever logger the caller provided.
 */
const stderrLogfmtLayer = Logger.replace(
  Logger.defaultLogger,
  Logger.withConsoleError(Logger.logfmtLogger),
);

/**
 * Run a log-only effect synchronously with its records rendered on stderr.
 *
 * @param effect — an effect that only logs (no failures, no requirements)
 */
export const runLogOnStderr = (effect: Effect.Effect<void>): void =>
  Effect.runSync(effect.pipe(Effect.provide(stderrLogfmtLayer)));
