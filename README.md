# Tabdeal Market Scanner — Stage 5.2

Independent research-only Worker for Tabdeal USDT spot markets. It never places orders.

## Current behavior
- Reads active USDT spot markets from Tabdeal `exchangeInfo`.
- Uses CoinPaprika `/v1/tickers` for aggregated coin-level USD 24h volume and 24h price change.
- Matches only unique asset symbols against Tabdeal USDT pairs; duplicate global symbols are excluded to avoid incorrect asset mapping.
- Ranks the matched markets by external aggregated USD 24h volume and checks Tabdeal order books for the top 10.
- Because Binance and Bybit public endpoints returned HTTP 451/403 restrictions from the deployed Worker environment, short-term candle analysis is explicitly disabled. All candidates remain `WATCH`; the scanner does not invent 15m momentum or bullish/bearish signals.
- Saves scan results to the existing `SCANNER_KV` namespace and retains the existing five-minute Cron.

## Data labels and limitations
- CoinPaprika volume is aggregated coin-level USD volume. It is **not** Tabdeal volume, and it is **not** USDT-pair turnover on any single exchange.
- Tabdeal depth is local order-book data, but order-book imbalance alone is not a directional prediction.
- Tabdeal public `trades` previously returned HTTP 403; no trade-flow signal is claimed.
- A short-term trend/candle provider must be independently verified as accessible before enabling directional forecasts.
- Research/simulation only. No exchange account, API credentials, or real orders are used.

## Endpoints
- `/` status
- `/ping`
- `/markets`
- `/scan` run scan now
- `/latest-scan`
- `/depth-analysis?symbol=BTCUSDT`
- `/collect?symbols=BTCUSDT,ETHUSDT`
- `/history?symbol=BTCUSDT&limit=30`
- `/trade-test?symbol=BTCUSDT&limit=1000`

## Deployment
Keep the existing independent Worker `tabdeal-market-scanner`, KV binding `SCANNER_KV` and Cron `*/5 * * * *`. Replace repository files with the contents of this folder, then commit. Do not change Zarava or any other Worker.
