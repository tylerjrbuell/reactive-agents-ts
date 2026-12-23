/**
 * `names` entries of the form `<server>/*` for discover-tools: each names every
 * catalog tool whose name starts with `<server>/` (case-sensitive).
 */

/**
 * Replace each `<server>/*` entry in `requested` with the exact names of the
 * matching tools. A glob matching nothing is returned in `emptyGlobs` so the
 * caller reports it as unmatched. Other entries pass through unchanged.
 */
export function expandServerGlobs(
  tools: ReadonlyArray<{ readonly name: string }>,
  requested: readonly string[],
): { readonly requested: readonly string[]; readonly emptyGlobs: readonly string[] } {
  const out: string[] = [];
  const emptyGlobs: string[] = [];
  for (const req of requested) {
    if (req.length <= 2 || !req.endsWith("/*")) {
      out.push(req);
      continue;
    }
    const prefix = req.slice(0, -1);
    const names = tools.filter((t) => t.name.startsWith(prefix)).map((t) => t.name);
    if (names.length === 0) emptyGlobs.push(req);
    else out.push(...names);
  }
  return { requested: out, emptyGlobs };
}
