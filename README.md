# Tabdeal Market Scanner — Stage 4 (read-only trade-feed diagnostic)

This is a diagnostic extension of the deployed Stage 3 scanner. It preserves the existing KV snapshot collector and 5-minute Cron schedule.

## New endpoint

`/trade-test?symbol=BTCUSDT&limit=1000`

Tests the official documented public spot REST trades endpoint and, if reachable, summarizes only the returned sample: sample count, oldest/newest timestamps, sample duration, quote volume, and buyer-/seller-aggressor volume. It is **not** a 24-hour volume figure and must not be used to rank markets by 24-hour volume.

The endpoint is read-only. No API keys, private account endpoints, order placement, or trading actions are used.

## Important source limitation

Tabdeal's official spot API documents `GET /r/api/v1/trades` as public, and `exchangeInfo` as the market-list endpoint. The official documentation's `special_margin/broadcast/` live-trade stream is for advanced leveraged markets, not spot; this project does not mislabel it as a spot feed. The spot trades REST request previously returned HTTP 403 from the user's Worker, so successful access must be verified before building volume-based ranking.

## Deploy

Replace the repository files with the contents of this ZIP, preserving the existing Cloudflare KV binding and Cron trigger. `wrangler.toml` retains the current namespace ID and schedule.

## Existing endpoints

- `/markets`
- `/depth-analysis?symbol=BTCUSDT`
- `/collect?symbols=BTCUSDT,ETHUSDT`
- `/history?symbol=BTCUSDT&limit=30`
- `/trade-test?symbol=BTCUSDT&limit=1000`

No real trades are placed. `tradingEnabled` remains false.
