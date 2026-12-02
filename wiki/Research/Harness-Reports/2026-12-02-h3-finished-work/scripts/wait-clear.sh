#!/usr/bin/env bash
# Block up to 170 s until no client holds an established connection to Ollama (:11434),
# so the next pass clears the contention preflight without --allow-contention.
for _ in $(seq 1 34); do
  n=$(ss -tn state established '( dport = :11434 )' | tail -n +2 | wc -l)
  [ "$n" -eq 0 ] && { echo "clear $(date +%T)"; exit 0; }
  sleep 5
done
echo "still busy $(date +%T)"; exit 1
