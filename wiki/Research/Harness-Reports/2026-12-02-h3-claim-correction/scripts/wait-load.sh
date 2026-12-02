#!/usr/bin/env bash
# Block up to 170 s until the 1-minute host load is under 0.7 per CPU (the H3 preflight refuses above 0.75)
# and no client holds a connection to Ollama (:11434). Never passes --allow-contention.
cpus=6 # the CPU count the preflight reported on this host ("host load 5.33 on 6 CPUs")
for _ in $(seq 1 34); do
  l=$(cut -d' ' -f1 /proc/loadavg)
  n=$(ss -tn state established '( dport = :11434 )' | tail -n +2 | wc -l)
  if awk -v l="$l" -v c="$cpus" 'BEGIN{exit !(l/c < 0.7)}' && [ "$n" -eq 0 ]; then echo "clear load=$l $(date +%T)"; exit 0; fi
  sleep 5
done
echo "still busy load=$l conns=$n $(date +%T)"; exit 1
