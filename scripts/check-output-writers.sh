#!/usr/bin/env bash
# Sole-writer gate for KernelState.output.
#
# commitDeliverable / commitAbstention / commitNoAnswer in
# kernel/loop/runner-helpers/deliverable.ts are the only code that may write a
# non-null KernelState.output. This gate fails when any other non-test .ts file
# under packages/reasoning/src passes an `output` key to a `transitionState(`
# call, so the rule is enforced by the gate instead of by prose comments.
#
# Rule: inside a `transitionState(` call, a key `output` at the top level of
# the patch object (depth call+1) is a violation unless its value is `null`
# (clearing is allowed) or the file is the owner. Shorthand `{ output }` is a
# violation. Nested objects (e.g. `meta: { output: ... }`) are not top-level.
# Not detected: a patch passed as a variable (`transitionState(s, patch)`).
#
# Interface:
#   OUTPUT_WRITERS_ROOT  scan root (default: packages/reasoning/src under the
#                        repo root). Tests point it at a fixture dir; the owner
#                        file is matched by the suffix kernel/loop/runner-helpers/deliverable.ts.
# Exit: 0 holds; 1 on a violation (prints file:line) or an empty scan.
#
# Usage: bash scripts/check-output-writers.sh

set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
SCAN_ROOT="${OUTPUT_WRITERS_ROOT:-$HERE/../packages/reasoning/src}"
OWNER_SUFFIX="kernel/loop/runner-helpers/deliverable.ts"

if [ ! -d "$SCAN_ROOT" ]; then
  echo "SCAN-EMPTY: $SCAN_ROOT is not a directory" >&2
  exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

find "$SCAN_ROOT" -type f -name '*.ts' ! -name '*.d.ts' ! -name '*.test.ts' ! -name '*.spec.ts' \
  ! -name '*.mutation.test.ts' ! -path '*/test/*' ! -path '*/tests/*' ! -path '*/__tests__/*' \
  | sort > "$tmp/files"

if [ ! -s "$tmp/files" ]; then
  echo "SCAN-EMPTY: no .ts files under $SCAN_ROOT (a check that cannot fail is theater)" >&2
  exit 1
fi

xargs awk -v owner="$OWNER_SUFFIX" '
function isid(c) { return c ~ /[A-Za-z0-9_$]/ }
FNR == 1 {
  depth = 0; sp = 0; blk = 0; tpl = 0; lastsig = ""
  skip = (length(FILENAME) >= length(owner) && substr(FILENAME, length(FILENAME) - length(owner) + 1) == owner)
}
skip { next }
{
  line = $0
  n = length(line)
  s = ""
  i = 1
  while (i <= n) {
    c = substr(line, i, 1); d = substr(line, i, 2)
    if (blk) { if (d == "*/") { blk = 0; i += 2 } else i++; continue }
    if (tpl) { if (c == "\\") i += 2; else { if (c == "`") tpl = 0; i++ }; continue }
    if (d == "//") break
    if (d == "/*") { blk = 1; i += 2; continue }
    if (c == "`") { tpl = 1; s = s " "; i++; continue }
    if (c == "\"" || c == "\047") {
      q = c; i++
      while (i <= n) { e = substr(line, i, 1); if (e == "\\") { i += 2; continue }; if (e == q) break; i++ }
      i++; s = s " "; continue
    }
    s = s c; i++
  }
  m = length(s)
  for (i = 1; i <= m; i++) {
    c = substr(s, i, 1)
    if (i > 1) { pc = substr(s, i - 1, 1); if (pc !~ /[ \t]/) lastsig = pc }
    if (substr(s, i, 16) == "transitionState(" && (i == 1 || !isid(substr(s, i - 1, 1)))) {
      depth++; sp++; base[sp] = depth; i += 15; lastsig = "("; continue
    }
    if (c == "(" || c == "[" || c == "{") { depth++; continue }
    if (c == ")" || c == "]" || c == "}") {
      depth--
      while (sp > 0 && depth < base[sp]) sp--
      continue
    }
    if (sp > 0 && depth == base[sp] + 1 && (lastsig == "{" || lastsig == ",") && substr(s, i, 6) == "output" && (i == 1 || (!isid(substr(s, i - 1, 1)) && substr(s, i - 1, 1) != "."))) {
      if (isid(substr(s, i + 6, 1))) continue
      rest = substr(s, i + 6)
      sub(/^[ \t]+/, "", rest)
      nc = substr(rest, 1, 1)
      if (nc == ":") {
        val = substr(rest, 2); sub(/^[ \t]+/, "", val)
        if (val ~ /^null([^A-Za-z0-9_$]|$)/) continue
        printf "%s:%d: output: written outside deliverable.ts\n", FILENAME, FNR; bad++
      } else if (nc == "," || nc == "}" || nc == "") {
        printf "%s:%d: shorthand output written outside deliverable.ts\n", FILENAME, FNR; bad++
      }
    }
  }
  if (m > 0) { pc = substr(s, m, 1); if (pc !~ /[ \t]/) lastsig = pc }
}
END {
  if (bad) {
    printf "%d raw KernelState.output write(s). Use commitDeliverable / commitAbstention / commitNoAnswer from kernel/loop/runner-helpers/deliverable.ts (output: null is allowed).\n", bad
    exit 1
  }
  print "output writers hold: only deliverable.ts writes a non-null KernelState.output"
}
' < "$tmp/files"
rc=$?
[ "$rc" -eq 0 ] && exit 0
exit 1
