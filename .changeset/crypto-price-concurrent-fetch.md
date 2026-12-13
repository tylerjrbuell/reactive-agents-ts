---
"@reactive-agents/tools": patch
---

The built-in `crypto-price` tool now shares one CoinGecko request between calls that arrive while a fetch is still in flight. Before, each call in a parallel tool batch missed the cache and sent its own request, which made CoinGecko 429s more likely. A failed fetch is not kept, so the next call tries again.
