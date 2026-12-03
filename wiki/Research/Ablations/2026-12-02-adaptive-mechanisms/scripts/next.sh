#!/usr/bin/env bash
# Run ONE foreground pass of the first unfinished (tier, arm) in scripts/queue.txt, then exit.
# Re-invoke until it prints "ALL DONE". A (tier, arm) is finished when its pass ends
# with remaining=0; it is then appended to .done. Other H3 models are unloaded first
# (one model resident at a time). The queue is in priority order (brief: off arms first,
# then final-turn thinking on thinking tiers, prefetch, act-or-answer on cogito/gemma and
# the capable tier, the bundle, recall from start, then the low-priority cells).
D=$(cd "$(dirname "$0")/.." && pwd)
touch "$D/.done"
while read -r tier arm; do
  [ -z "$tier" ] || [ "${tier:0:1}" = "#" ] && continue
  grep -qx "$tier $arm" "$D/.done" && continue
  for m in qwen3:4b cogito:8b gemma4:e4b qwen3:14b; do
    [ "$m" != "$tier" ] && ollama ps | grep -q "^$m " && ollama stop "$m"
  done
  # Wait (up to WAIT_SEC) for other Ollama clients to go away; the preflight refuses otherwise.
  w=0; while [ "$(ss -tn | grep -c ':11434 ')" -gt 0 ] && [ $w -lt "${WAIT_SEC:-0}" ]; do timeout 5 tail -f /dev/null; w=$((w + 5)); done
  echo "next: $tier $arm (waited ${w}s, ollama conns $(ss -tn | grep -c ':11434 '))"
  out=$(bash "$D/scripts/pass.sh" "$tier" "$arm")
  echo "$out"
  if echo "$out" | grep -q "remaining=0"; then echo "$tier $arm" >> "$D/.done"; echo "finished $tier $arm"; fi
  exit 0
done < "$D/scripts/queue.txt"
echo "ALL DONE"
