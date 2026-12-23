| source | path present | jsonl files | traces | not a trace | unreadable | runs |
|---|---|---|---|---|---|---|
| benchmarks | yes | 7 | 7 | 0 | 0 | 7 |
| wiki | yes | 800 | 612 | 188 | 0 | 612 |
| home-traces | yes | 5440 | 5440 | 0 | 0 | 5440 |

Traces scanned: 6059.

| rank | group | metric | applicable traces | firing | rate | events | volume | note |
|---|---|---|---|---|---|---|---|---|
| 1 | context | standing-frame section present | 1183 | 1168 | 98.7% | 3842 exchanges | 3473059 chars | of 4875 attributed exchanges; only traces recorded after context attribution carry sections |
| 2 | cache | cache_read tokens > 0 | 339 | 300 | 88.5% | 1184 exchanges | 7722649 cache-read tokens of 11307708 tokens in (cache-creation 360261) | applicable = traces whose exchanges report a cache_read figure (even 0); traces from providers with no cache figure are excluded |
| 3 | context | guidance section present | 1183 | 896 | 75.7% | 1758 exchanges | 585916 chars | kind split is not on the exchange; see guidance-kind rows (snapshots) and signal rows |
| 4 | guidance-kind | actReminder | 5856 | 3240 | 55.3% | 6247 snapshots | 1170662 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 5 | context | harness tail recorded | 1183 | 461 | 39.0% | 1347 exchanges | 914389 chars | standing frame + remaining steps + resource meter |
| 6 | observation-masking | eligible (> 4 executed results, an older one > 400 chars) | 2311 | 500 | 21.6% | 12490 executed tool results | n/a | raw trace result chars (clipped results read short); default switch is OFF, so eligibility is potential not activation |
| 7 | observation-masking | loose test (> 4 results over 400 chars) | 2311 | 409 | 17.7% | 6452 results over 400 chars | n/a | the brief's wording; ignores order and meta tools |
| 8 | signal-kind | redirect | 6059 | 579 | 9.6% | 1062 signals | 119637 chars | harness-signal-injected; every trace is applicable (absence of the event reads as not fired) |
| 9 | guidance-kind | errorRecovery | 5856 | 542 | 9.3% | 1569 snapshots | 285694 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 10 | signal-kind | other | 6059 | 537 | 8.9% | 1005 signals | 140356 chars | harness-signal-injected; every trace is applicable (absence of the event reads as not fired) |
| 11 | guidance-kind | qualityGateHint | 5856 | 334 | 5.7% | 532 snapshots | 232158 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 12 | guidance-kind | pendingSignals | 5856 | 282 | 4.8% | 431 snapshots | 0 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 13 | guidance-kind | icsGuidance | 5856 | 233 | 4.0% | 2734 snapshots | 747307 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 14 | signal-kind | nudge | 6059 | 231 | 3.8% | 537 signals | 72399 chars | harness-signal-injected; every trace is applicable (absence of the event reads as not fired) |
| 15 | guidance-kind | loopDetected | 5856 | 131 | 2.2% | 197 snapshots | 0 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 16 | guidance-kind | gatherDedup | 5856 | 123 | 2.1% | 314 snapshots | 61530 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 17 | guidance-kind | toolUnavailable | 5856 | 103 | 1.8% | 251 snapshots | 65807 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 18 | guidance-kind | toolRecovery | 5856 | 76 | 1.3% | 137 snapshots | 28774 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 19 | guidance-kind | requiredToolsPending | 5856 | 69 | 1.2% | 209 snapshots | 0 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 20 | guidance-kind | checklistReminder | 5856 | 51 | 0.9% | 100 snapshots | 49119 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 21 | guidance-kind | loopWarning | 5856 | 36 | 0.6% | 65 snapshots | 21285 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| 22 | signal-kind | block | 6059 | 27 | 0.4% | 33 signals | 1775 chars | harness-signal-injected; every trace is applicable (absence of the event reads as not fired) |
| 23 | guidance-kind | oracleGuidance | 5856 | 5 | 0.1% | 17 snapshots | 2062 chars (text kinds only; flags and lists count 0) | pending at a kernel-state-snapshot; upper bound on turns |
| - | cache | stableMessageCount vs cache_read | 0 | 0 | n/a | 0  | n/a | n/a: stableMessageCount is set on the provider request only; no trace event or exchange field carries it, so it cannot be joined to cache_read |
