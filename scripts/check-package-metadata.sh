#!/usr/bin/env bash
# Package metadata gate (2026-12-03). Every public package under packages/*,
# apps/cli and apps/cortex must carry the npm metadata and files it publishes
# with: description, license, repository (with directory), homepage, bugs,
# README.md, LICENSE, and each file its `files` array names. v0.20.0 shipped
# 20 packages with no licence text because nothing checked this.
#
# Rules and rationale: scripts/check-package-metadata.ts
#
# Usage: bash scripts/check-package-metadata.sh
# Exit: non-zero on any gap; prints one `package: field: problem` line per gap.

set -euo pipefail
cd "$(dirname "$0")/.."
bun scripts/check-package-metadata.ts
