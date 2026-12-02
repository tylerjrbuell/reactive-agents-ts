// File: src/ollama-holders.ts — who holds the Ollama port when the contention preflight refuses.
//
// The preflight (`preflight-provenance.ts`) counted foreign connections on
// :11434 but did not say whose they were, so a refused pass cost a diagnosis
// every time (2026-12-02 adaptive A/B: a `repo ci` bun test, the Cortex dev
// stack with 30 connections, then an unidentified client). This module maps
// each client-side socket on the Ollama port to the process holding it, names
// what that process likely is, and suggests the exact stop command.
//
// Read-only: it never signals a process. Linux /proc only, node built-ins
// only; anywhere /proc is unreadable it yields no holders and the caller keeps
// the bare connection count. The parser (`clientSocketInodes`) and the naming
// (`classifyHolder`, `formatHolders`) are pure, so a test pins them on a
// stubbed process list.
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { homedir } from "node:os"

/** What a holder of Ollama connections most likely is. */
export type HolderKind = "cortex" | "bench" | "bun-test" | "ollama-cli" | "unknown"

/** One process seen on the host, as read from /proc (or stubbed in a test). */
export interface HolderProcess {
  readonly pid: number
  readonly ppid: number
  /** argv joined with spaces. */
  readonly cmdline: string
  /** Working directory; null when unreadable. */
  readonly cwd: string | null
  /** The parent's argv joined with spaces; null when unreadable. */
  readonly parentCmdline: string | null
}

/** A process holding client connections to the Ollama port. */
export interface OllamaHolder extends HolderProcess {
  readonly connections: number
  readonly kind: HolderKind
  /** Plain words: which session or app this likely is. */
  readonly label: string
  /** The exact command that stops it (the preflight never runs it). */
  readonly stop: string
}

/**
 * Socket inodes of the CLIENT ends of ESTABLISHED connections to `port` in
 * `/proc/net/tcp` (+ `tcp6`) text: rows whose REMOTE port is `port`. Our own
 * sockets (`own`) are left out. Pure parser; `st` 01 = ESTABLISHED.
 */
export function clientSocketInodes(procNetTcp: string, port: number, own: ReadonlySet<string> = new Set()): string[] {
  const hexPort = port.toString(16).toUpperCase().padStart(4, "0")
  return procNetTcp
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((c) => c[3] === "01" && c[2] !== undefined && c[2].slice(c[2].lastIndexOf(":") + 1).toUpperCase() === hexPort)
    .map((c) => c[9] ?? "")
    .filter((inode) => inode !== "" && inode !== "0" && !own.has(inode))
}

const has = (text: string | null, re: RegExp): boolean => text !== null && re.test(text)

/** Name a holder and the command that stops it. Pure. */
export function classifyHolder(p: HolderProcess): { readonly kind: HolderKind; readonly label: string; readonly stop: string } {
  const kill = `kill ${p.pid}`
  const where = `${p.cmdline} ${p.cwd ?? ""}`
  if (has(where, /apps\/cortex\b|cortex\/server\/index\.ts|dev-stack\.ts/)) {
    return {
      kind: "cortex",
      label: "Cortex dev stack (its server keeps model connections open)",
      stop: `${kill}   (or Ctrl-C in its terminal; a detached stack: bun run apps/cortex/scripts/dev-stack.ts stop)`,
    }
  }
  if (has(where, /run-h3(-extra)?\.ts|benchmarks\/src\/(run|driver\/cli|spikes\/[\w-]+)\.ts|bench:drive/)) {
    return { kind: "bench", label: "another bench run (H3 or a bench session)", stop: kill }
  }
  const argv = p.cmdline.split(" ")
  if (/(^|\/)bun$/.test(argv[0] ?? "") && argv.slice(1, 3).includes("test")) {
    // `bun run repo <cmd>` runs `bun tools/repo/src/cli.ts <cmd>`.
    const repo = String.raw`(?:\brepo(?:\.ts)?|tools/repo/src/cli\.ts)\s+`
    const from = has(p.parentCmdline, new RegExp(`${repo}ci\\b`)) ? " started by `bun run repo ci`"
      : has(p.parentCmdline, new RegExp(`${repo}(?:test|verify|check)\\b`)) ? " started by `bun run repo`"
      : ""
    return { kind: "bun-test", label: `a bun test run${from} (live-model tests call Ollama)`, stop: kill }
  }
  if (/(^|\/)ollama\s+run\b/.test(p.cmdline)) {
    return { kind: "ollama-cli", label: "an interactive `ollama run` session", stop: `${kill}   (or /bye in its terminal)` }
  }
  return { kind: "unknown", label: "an unidentified Ollama client", stop: kill }
}

/** argv shortened for a terminal: home dir as `~`, at most `max` chars. */
export function shortCmdline(cmdline: string, max = 110, home: string = homedir()): string {
  const s = home.length > 1 ? cmdline.split(home).join("~") : cmdline
  return s.length > max ? `${s.slice(0, max - 3)}...` : s
}

/**
 * Holders of the client sockets `inodes`, from a stubbed or real process list.
 * `socketsOf(pid)` lists a process's socket inodes. Pure given its inputs.
 */
export function holdersOf(
  inodes: readonly string[],
  processes: readonly HolderProcess[],
  socketsOf: (pid: number) => readonly string[],
): OllamaHolder[] {
  const wanted = new Set(inodes)
  const out: OllamaHolder[] = []
  for (const p of processes) {
    if (wanted.size === 0) break
    const mine = socketsOf(p.pid).filter((i) => wanted.has(i))
    if (mine.length === 0) continue
    for (const i of mine) wanted.delete(i)
    out.push({ ...p, connections: mine.length, ...classifyHolder(p) })
  }
  return out.sort((a, b) => b.connections - a.connections)
}

/**
 * Terminal lines naming each holder: pid, connections, kind, short command
 * line, cwd and the stop command. `total` = all foreign connections counted;
 * the ones no visible process holds are named as such.
 */
export function formatHolders(holders: readonly OllamaHolder[], total: number | null, home: string = homedir()): string[] {
  const lines = holders.map(
    (h) =>
      `  holder pid ${h.pid}: ${h.connections} connection(s), likely ${h.label}\n` +
      `    cmd: ${shortCmdline(h.cmdline, 110, home)}\n` +
      `    cwd: ${h.cwd === null ? "(unreadable)" : shortCmdline(h.cwd, 110, home)}\n` +
      `    stop: ${h.stop}`,
  )
  const seen = holders.reduce((n, h) => n + h.connections, 0)
  const unseen = total === null ? 0 : total - seen
  if (unseen > 0) {
    lines.push(
      `  ${unseen} connection(s) held by no process this user can see (another user, a container or a remote host); list them with: sudo ss -tnp 'dport = :11434'`,
    )
  }
  return lines
}

// ── host observation (fail-soft, Linux /proc) ─────────────────────────────────

const read = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

const argvOf = (pid: number): string | null => {
  const raw = read(`/proc/${pid}/cmdline`)
  return raw === null || raw === "" ? null : raw.split("\0").filter((a) => a.length > 0).join(" ")
}

const ppidOf = (pid: number): number => {
  const stat = read(`/proc/${pid}/stat`) ?? ""
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) || 0
}

/** Socket inodes (`socket:[N]` fds) held by `pid`; empty when unreadable. */
export function socketInodesOfPid(pid: number): string[] {
  try {
    return readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))
        return m?.[1] !== undefined ? [m[1]] : []
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}

/** Every process this user can read in /proc; empty off Linux. */
export function listProcesses(): HolderProcess[] {
  let pids: number[]
  try {
    pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number)
  } catch {
    return []
  }
  return pids.flatMap((pid): HolderProcess[] => {
    const cmdline = argvOf(pid)
    if (cmdline === null) return []
    const ppid = ppidOf(pid)
    let cwd: string | null = null
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`)
    } catch {
      cwd = null
    }
    return [{ pid, ppid, cmdline, cwd, parentCmdline: ppid > 0 ? argvOf(ppid) : null }]
  })
}

/** Holders of the foreign client connections to `port` on this host; [] when /proc is unreadable. */
export function findOllamaHolders(procNetTcp: string, port: number, own: ReadonlySet<string>): OllamaHolder[] {
  const inodes = clientSocketInodes(procNetTcp, port, own)
  if (inodes.length === 0) return []
  return holdersOf(inodes, listProcesses().filter((p) => p.pid !== process.pid), socketInodesOfPid)
}
