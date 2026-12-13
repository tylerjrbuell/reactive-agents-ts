#!/usr/bin/env bash
# Slim-install and optional-peer boundary gate (#310).
#
# Verifies that heavy provider SDKs (@anthropic-ai/sdk, openai, @google/genai,
# ollama) and @opentelemetry/* stay behind optional peerDependencies + lazy
# dynamic imports so default installs do not pull unused SDKs or OTel.
#
# Rules and `--measure` profiler: scripts/check-slim-install.ts
#
# Usage: bash scripts/check-slim-install.sh
# Exit: non-zero on any boundary violation.

set -euo pipefail
cd "$(dirname "$0")/.."
bun scripts/check-slim-install.ts
