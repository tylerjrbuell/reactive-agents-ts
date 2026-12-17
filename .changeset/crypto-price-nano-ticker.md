---
"@reactive-agents/tools": patch
---

The built-in `crypto-price` tool now accepts Nano's older tickers `NANO` and `XRB` beside `XNO`; all three resolve to the CoinGecko id `nano`. Kraken and many price feeds still list Nano as `NANO`, so a model that asks for it no longer gets `notFound`.
