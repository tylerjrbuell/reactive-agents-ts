#!/usr/bin/env bash
# Order control: run `fab` FIRST (warm-up, discarded) then `base`, so base is measured in the warm position the other arms had.
cd /home/tylerbuell/qa-r5b-bench-wt || exit 1
OUT=out/warm
mkdir -p "$OUT" out/logs
TASKS="tr-empty-file tr-missing-field tr-short-file tr-empty-summary tr-missing-duration tr-empty-list h3-exact-value h3-continuation h3-required-tools"
for model in ${WARM_MODELS:-qwen3-4b cogito-8b}; do
  case "$model" in qwen3-4b) other=cogito:8b ;; cogito-8b) other=qwen3:4b ;; esac
  ollama stop "$other" >/dev/null 2>&1
  for task in $TASKS; do
    f="$OUT/$model--$task.json"
    [ -s "$f" ] && continue
    for attempt in $(seq 1 240); do
      timeout 1500 bun qa-session/run.ts --models "$model" --task "$task" --runs 5 --seed 5200 --variant fab,base \
        --timeout-ms 150000 --trace-dir "benchmark-traces/qa-grounding-warm/$model" --output "$PWD/$f.tmp" \
        >"out/logs/warm-$model--$task.log" 2>&1
      rc=$?
      [ "$rc" = 2 ] && { sleep 30; continue; }
      [ "$rc" = 0 ] && mv "$f.tmp" "$f"
      break
    done
  done
done
echo WARM-COMPLETE >> out/logs/matrix.status
