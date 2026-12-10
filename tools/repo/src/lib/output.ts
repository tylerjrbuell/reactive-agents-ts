/** Output contract shared by every repo-CLI command. */

/** Sinks for process output; injectable so tests can capture. */
export interface Streams {
  stdout(text: string): void
  stderr(text: string): void
}

/**
 * Command I/O. `fail` prints the message then `next: <cmd>` and returns exit code 1;
 * `usage` does the same for caller mistakes and returns exit code 2. These two own the
 * `next:` line format.
 */
export interface Io {
  json: boolean
  /** `--full` given: output cap lifted. */
  full: boolean
  /** Capped line output: past {@link OUTPUT_CAP} lines it is dropped and counted for `flush`. Returns false when dropped. */
  out(text: string): boolean
  /** Uncapped line output for load-bearing lines (summaries, footers). */
  result(text: string): void
  /** Write the dropped lines uncapped (e.g. a failing check's detail) and un-count them from the overflow line. */
  replay(lines: readonly string[]): void
  /** Emit the `... N more (use --full)` suffix when `out` dropped lines. Call once, last. */
  flush(): void
  data(value: unknown): void
  fail(message: string, next: string): number
  usage(message: string, next: string): number
}

/** Default max lines of capped `out` per command run. */
export const OUTPUT_CAP = 40

/** Settles once stdout drains after a write that hit backpressure; undefined when nothing is queued. */
let stdoutPending: Promise<void> | undefined

/** Streams backed by the real process. */
export const processStreams: Streams = {
  stdout: (t) => {
    if (!process.stdout.write(t) && stdoutPending === undefined) {
      stdoutPending = new Promise((done) =>
        process.stdout.once("drain", () => {
          stdoutPending = undefined
          done()
        }),
      )
    }
  },
  stderr: (t) => void process.stderr.write(t),
}

/**
 * Wait until queued stdout is flushed. Call before `process.exit`: exiting earlier cuts piped output
 * at the 64 KB pipe buffer (a large `--json` report reached `| jq` truncated).
 */
export async function drainStdout(): Promise<void> {
  while (stdoutPending !== undefined) await stdoutPending
}

/** Build an Io. In json mode `out` is silent and `data` prints one JSON document. */
export function makeIo(json: boolean, streams: Streams, full = false): Io {
  let lines = 0
  let dropped = 0
  const overflow = (): void => {
    if (!json && dropped > 0) streams.stdout(`... ${dropped} more (use --full)\n`)
    dropped = 0
  }
  return {
    json,
    full,
    out: (text) => {
      if (json) return true
      if (!full && lines >= OUTPUT_CAP) {
        dropped += 1
        return false
      }
      lines += 1
      streams.stdout(`${text}\n`)
      return true
    },
    replay: (ls) => {
      if (json) return
      for (const l of ls) streams.stdout(`${l}\n`)
      dropped = Math.max(0, dropped - ls.length)
    },
    result: (text) => {
      overflow()
      if (!json) streams.stdout(`${text}\n`)
    },
    flush: overflow,
    data: (value) => {
      if (json) streams.stdout(`${JSON.stringify(value, null, 2)}\n`)
    },
    fail: (message, next) => {
      overflow()
      streams.stderr(`${message}\nnext: ${next}\n`)
      return 1
    },
    usage: (message, next) => {
      overflow()
      streams.stderr(`${message}\nnext: ${next}\n`)
      return 2
    },
  }
}
