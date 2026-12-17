---
"@reactive-agents/tools": patch
---

Fix `find` results overwriting each other: two `find` calls that stored a large result set in the same millisecond (for example in one parallel tool batch) got the same `storedAs` key, so `recall` of the first key returned the other query's results. The key is now chosen and written in one atomic step (`_find_<ms>`, then `_find_<ms>_2`, `_find_<ms>_3`), and calls that do not collide keep the old key format (#366). Thanks to @dhyabi2 for finding and fixing this.
