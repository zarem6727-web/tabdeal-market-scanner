# Tabdeal Market Scanner — Stage 5

Independent research-only Worker for Tabdeal USDT spot markets. It does not place orders.

## What it does
- Reads the active USDT spot market list from Tabdeal `exchangeInfo`.
- Intersects those symbols with Binance public spot 24-hour ticker data, with Bybit public spot ticker as fallback if Binance returns an access error and ranks the matched markets by global `quoteVolume` (USDT).
- Takes the top 100 by global 24-hour quote volume and requests 15-minute candles to calculate short-term momentum, relative volume, and a 20-candle breakout flag.
- Builds a technical top 10 and checks the Tabdeal order book for those symbols.
- Returns up to five bullish research candidates when the score and momentum filters agree.
- Runs the scan every five minutes and saves the latest result plus history in `SCANNER_KV`.

## Important data distinction
Binance 24-hour volume is a global-market proxy, not volume traded specifically on Tabdeal. Tabdeal order-book data is used for local liquidity confirmation. Tabdeal public `trades` previously returned HTTP 403, so trade-flow is not fabricated or used as a required signal. `/trade-test` remains available for a later re-test.

## Endpoints
- `/` — status and endpoint list
- `/ping`
- `/markets`
- `/scan` — run a scan now (may take several seconds)
- `/latest-scan` — latest saved scan
- `/depth-analysis?symbol=BTCUSDT`
- `/collect?symbols=BTCUSDT,ETHUSDT`
- `/history?symbol=BTCUSDT&limit=30`
- `/trade-test?symbol=BTCUSDT&limit=1000`

## Deployment
Keep the existing independent Worker `tabdeal-market-scanner`, its existing KV namespace binding `SCANNER_KV`, and the existing `*/5 * * * *` cron. Replace the repository contents with this folder's contents (not the outer folder itself), then commit. Do not change Zarava or any other Worker.

## Research limitations
- Global volume and price action are measured on Binance spot when available, otherwise Bybit spot, while the market universe and order-book confirmation come from Tabdeal.
- The Binance symbol intersection excludes Tabdeal symbols not listed on Binance with the exact concatenated symbol.
- A top-100 scan makes up to 100 candle requests plus up to 10 Tabdeal depth requests; upstream rate limits or timeouts can reduce coverage. The response reports coverage.
- The score is an experimental screening heuristic, not a guaranteed prediction. Validate it with recorded outcomes before relying on it.
- No real orders, keys, credentials, or account access are used.

## Provider fallback update
If both Binance ticker hosts return an access error (such as HTTP 403), the Worker falls back to Bybit public spot `/v5/market/tickers?category=spot` and Bybit public spot klines. The selected provider is reported in `universe.globalVolumeSource`. No proxy or access-control circumvention is used.
