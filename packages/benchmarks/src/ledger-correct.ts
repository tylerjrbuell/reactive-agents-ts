// File: src/ledger-correct.ts
//
// Correct one gate entry of the improvement ledger through the writer, never
// by hand. Re-derives the entry's status and regression-baseline pin from its
// stored decision (correctGateEntry in ledger.ts) and records why:
//
//   bun run packages/benchmarks/src/ledger-correct.ts \
//     --ledger wiki/Research/Harness-Reports/improvement-ledger.json \
//     --id <entry id> --reason "<why the booked status was wrong>"
//
// Prints the before/after status and pin. Exit 1 when the id is unknown or the
// entry is not a gate entry (the ledger file is left untouched); exit 2 on
// missing arguments.
import { correctGateEntry, loadLedger, saveLedger, type CorrectGateEntryResult, type ImprovementEntry } from "./ledger.js"

/** Parsed `--ledger <path> --id <id> --reason <text>`; a missing flag stays undefined. */
export interface LedgerCorrectArgs {
  readonly ledger?: string
  readonly id?: string
  readonly reason?: string
}

/** Parse `--ledger <path> --id <id> --reason <text>`. Unknown arguments are ignored. */
export function parseLedgerCorrectArgs(argv: readonly string[]): LedgerCorrectArgs {
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const ledger = value("--ledger")
  const id = value("--id")
  const reason = value("--reason")
  return {
    ...(ledger !== undefined ? { ledger } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

const pinOf = (e: ImprovementEntry): string => {
  const pin = e.regressionBaseline
  if (pin === undefined) return "no pin"
  return `pin ${pin.liftPp >= 0 ? "+" : ""}${pin.liftPp.toFixed(2)}pp`
}

/** One-line before/after summary of a correction, or the error. */
export function formatLedgerCorrection(r: CorrectGateEntryResult): string {
  if (!r.ok) return `ledger-correct: ${r.kind}: ${r.error}`
  return `corrected ${r.after.id} (decision ${r.after.decision}): ${r.before.status}, ${pinOf(r.before)} -> ${r.after.status}, ${pinOf(r.after)}`
}

/**
 * Load the ledger at `path`, correct entry `id`, and save it only when the
 * correction succeeded. Returns the correction result.
 */
export async function correctLedgerFile(
  path: string,
  p: { readonly id: string; readonly reason: string; readonly correctedAt: string },
): Promise<CorrectGateEntryResult> {
  const result = correctGateEntry(await loadLedger(path), p)
  if (result.ok) await saveLedger(path, result.ledger)
  return result
}

// CLI entry only; importing this module (tests) has no side effects.
if (import.meta.main) {
  const { ledger, id, reason } = parseLedgerCorrectArgs(process.argv.slice(2))
  if (ledger === undefined || id === undefined || reason === undefined) {
    console.error("usage: bun run packages/benchmarks/src/ledger-correct.ts --ledger <path> --id <entry id> --reason <text>")
    process.exit(2)
  }
  const result = await correctLedgerFile(ledger, { id, reason, correctedAt: new Date().toISOString() })
  const line = formatLedgerCorrection(result)
  if (!result.ok) {
    console.error(line)
    process.exit(1)
  }
  console.log(line)
}
