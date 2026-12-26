# Tabdeal Market Scanner — Stage 5.3

Independent research/simulation Worker. No real orders are placed.

## Data sources
- Tabdeal public `exchangeInfo` for the active USDT spot market universe.
- OKX public SPOT tickers for external 24h USDT quote turnover and 24h price change.
- OKX public SPOT 15-minute candles for the top 10 volume-matched candidates.
- Tabdeal public order-book depth for local confirmation.

**Important:** OKX turnover is external exchange volume, not Tabdeal volume. Tabdeal trades REST previously returned HTTP 403 and is not used. The scanner never submits orders.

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
Keep the existing `SCANNER_KV` namespace binding and 5-minute cron in `wrangler.toml`. Deploy this folder to the independent `tabdeal-market-scanner` Worker only.
