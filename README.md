# Tabdeal Market Scanner — Stage 3

Read-only snapshot collector. It does not place orders.

## Files
- `src/index.js`: Worker endpoints and scheduled collector.
- `wrangler.toml`: cron and KV binding configuration.

## Required one-time Cloudflare setup
Create a Workers KV namespace, then replace `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` in `wrangler.toml` with its namespace ID. The binding name must remain `SCANNER_KV`.

The cron expression runs every 5 minutes after the Worker is deployed with this configuration. Until KV is bound, `/collect` can fetch snapshots but cannot persist them, and `/history` will return a configuration error.

## Endpoints
- `/markets` — lists active USDT markets.
- `/depth-analysis?symbol=BTCUSDT` — one live order-book snapshot.
- `/collect?symbols=BTCUSDT,ETHUSDT` — collects up to 10 symbols and saves each snapshot when KV is configured.
- `/history?symbol=BTCUSDT&limit=30` — returns recent stored snapshots.

Default scheduled symbols are BTCUSDT and ETHUSDT. Set `SCAN_SYMBOLS` in Worker variables to a comma-separated list (up to 10 for this initial stage).

## Important
This stage records order-book snapshots, not executed trade volume. Order-book imbalance alone is not a buy/sell signal. The 100-market ranking by real traded volume remains pending a verified volume source.
