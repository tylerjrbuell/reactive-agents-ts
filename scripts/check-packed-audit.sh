#!/usr/bin/env bash
# Packed-umbrella audit gate (#309).
#
# A fresh `npm install reactive-agents` showed 17 high / 12 moderate advisories
# and no release gate looked at that tree. scripts/test-clean-install.ts already
# packs every publishable package and installs the tarballs with npm into
# $CLEAN_INSTALL_DIR/project (default /tmp/rax-clean-install-test/project). This
# gate audits that exact tree, which is what a user gets, not the workspace.
#
# Decision rule: any advisory of severity high or critical in the production
# tree fails (`npm audit --omit=dev --audit-level=high`). Moderate and low are
# printed, never failing.
#
# Skips (exit 0, with a message) when the clean-install project is absent or the
# registry is unreachable, so `repo check --all` stays usable offline. Set
# REQUIRE_PACKED_AUDIT=1 (the release preflight does) to turn both skips into
# failures; CI=true alone does not, because ci.yml runs `check --all` before any
# clean install exists.
#
# Usage: bash scripts/check-packed-audit.sh [PROJECT_DIR]

set -u

DIR="${1:-${CLEAN_INSTALL_DIR:-/tmp/rax-clean-install-test}/project}"
REQUIRE="${REQUIRE_PACKED_AUDIT:-0}"

skip() {
  if [ "$REQUIRE" = "1" ]; then
    echo "❌ check-packed-audit: $1 (REQUIRE_PACKED_AUDIT=1)"
    exit 1
  fi
  echo "⚠️  check-packed-audit: skipped, $1"
  echo "next: bun run scripts/test-clean-install.ts, then bash scripts/check-packed-audit.sh"
  exit 0
}

[ -f "$DIR/package-lock.json" ] || skip "no npm-installed clean-install project at $DIR"

OUT="$(cd "$DIR" && npm audit --omit=dev --audit-level=high 2>&1)"
CODE=$?

if echo "$OUT" | /usr/bin/grep -qE 'ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|audit endpoint returned an error|FETCH_ERROR'; then
  echo "$OUT" | tail -5
  skip "npm registry unreachable"
fi

if [ "$CODE" -ne 0 ]; then
  echo "$OUT" | tail -80
  echo "❌ check-packed-audit: high or critical advisories in the packed umbrella tree ($DIR)"
  echo "next: npm audit --omit=dev in $DIR to see paths, then bump or override the vulnerable dependency in the owning package.json"
  exit 1
fi

echo "$OUT" | tail -15
echo "✅ check-packed-audit: no high or critical advisories (moderate and low are reported above, not failing)"
