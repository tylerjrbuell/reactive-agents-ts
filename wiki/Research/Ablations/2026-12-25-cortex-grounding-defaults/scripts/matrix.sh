#!/usr/bin/env bash
# Resumable chunk loop: one chunk = (model, task) x all 6 arms x n runs. A chunk whose output file exists is skipped.
cd /home/tylerbuell/qa-r5b-bench-wt || exit 1
RUNS="${RUNS:-5}"
OUT=out/main
mkdir -p "$OUT" out/logs
TASKS="tr-empty-file tr-missing-field tr-short-file tr-empty-summary tr-missing-duration tr-empty-list h3-exact-value h3-continuation h3-required-tools"
for model in qwen3-4b cogito-8b; do
  case "$model" in qwen3-4b) tag=qwen3:4b; other=cogito:8b ;; cogito-8b) tag=cogito:8b; other=qwen3:4b ;; esac
  ollama stop "$other" >/dev/null 2>&1
  for task in $TASKS; do
    f="$OUT/$model--$task.json"
    [ -s "$f" ] && continue
    # exit 2 = preflight refused (another Ollama client is active): wait and retry, never --allow-contention.
    for attempt in $(seq 1 240); do
      timeout 1500 bun qa-session/run.ts --models "$model" --task "$task" --runs "$RUNS" --seed 5200 \
        --timeout-ms 150000 --trace-dir "benchmark-traces/qa-grounding/$model" --output "$PWD/$f.tmp" \
        >"out/logs/$model--$task.log" 2>&1
      rc=$?
      [ "$rc" = 2 ] && { sleep 30; continue; }
      [ "$rc" = 0 ] && mv "$f.tmp" "$f"
      break
    done
  done
done
echo MATRIX-COMPLETE >> out/logs/matrix.status
