---
"@reactive-agents/tools": patch
---

Enforce `RecallConfig.maxEntries` and `RecallConfig.maxTotalBytes` on `recall` write mode: writes whose UTF-8 byte length exceeds `maxTotalBytes` are rejected without mutating the store, updating an existing key refreshes its recency, and oldest entries (FIFO by Map insertion order) are evicted until entry count and aggregate UTF-8 bytes fit within the configured limits (never evicting the key just written).
