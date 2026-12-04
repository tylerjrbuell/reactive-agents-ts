/**
 * Tagged error for a server configuration the package refuses to start with
 * (for example a wildcard bind without `allowedHosts`). Same shape as
 * runtime-shim's `PublicUrlError`: a plain `Error` subclass with a `_tag`, since
 * this package is promise-based and does not depend on `effect`.
 */
export class McpServerConfigError extends Error {
  /** Discriminant for `_tag` dispatch (`Effect.catchTag` after `Effect.tryPromise` mapping). */
  readonly _tag = "McpServerConfigError" as const;
  constructor(message: string) {
    super(message);
    this.name = "McpServerConfigError";
  }
}

/**
 * A run that exceeded `runTimeoutMs`. The caller sees only the generic "Agent run timed
 * out" tool error; this error goes to `onError`, so the timeout is still observable.
 */
export class McpRunTimeoutError extends Error {
  /** Discriminant for `_tag` dispatch, same convention as {@link McpServerConfigError}. */
  readonly _tag = "McpRunTimeoutError" as const;
  constructor(timeoutMs: number) {
    super(`agent run exceeded runTimeoutMs (${timeoutMs} ms)`);
    this.name = "McpRunTimeoutError";
  }
}

/** The `message` of a thrown value: its `message` string when it has one, else `String(value)`. */
export function messageOf(thrown: unknown): string {
  if (typeof thrown === "object" && thrown !== null && "message" in thrown && typeof thrown.message === "string") {
    return thrown.message;
  }
  return String(thrown);
}
