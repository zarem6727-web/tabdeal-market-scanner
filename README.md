# Tabdeal Market Scanner — Stage 5.4

Independent research/simulation Cloudflare Worker. **No real orders are placed.**

## Data sources and method
- Tabdeal public `exchangeInfo` for active USDT spot markets.
- OKX public SPOT tickers for external 24h USDT quote turnover (not Tabdeal volume).
- OKX public SPOT 15-minute and 5-minute candles for the top 10 non-stablecoin candidates.
- Tabdeal public order-book depth for local confirmation.
- Candle requests are sequential with a 650ms pause. Successful candles are cached in `SCANNER_KV`; fallback is permitted only for cache entries no older than 30 minutes. Any stale fallback is WATCH-only and cannot create a directional candidate.
- Stablecoins are excluded from the momentum shortlist but remain visible in the ranked top-100 universe.

## Endpoints
- `/ping`
- `/markets`
- `/scan` and `/scan-now`
- `/latest-scan`
- `/depth-analysis?symbol=BTCUSDT`
- `/collect?symbols=BTCUSDT,ETHUSDT`
- `/history?symbol=BTCUSDT&limit=30`
- `/trade-test?symbol=BTCUSDT&limit=1000` (diagnostic only; may be blocked)

## Deployment
Deploy this folder to the independent `tabdeal-market-scanner` Worker only. Preserve the existing `SCANNER_KV` binding and 5-minute cron in `wrangler.toml`. Do not change Zarava or other Workers.
