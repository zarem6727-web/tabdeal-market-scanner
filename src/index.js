
const TABDEAL_API = "https://api1.tabdeal.org/r/api/v1";
const BINANCE_API = "https://api.binance.com/api/v3";
const BYBIT_API = "https://api.bybit.com/v5/market";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function out(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: JSON_HEADERS });
}
function cleanSymbol(value) {
  const s = String(value || "").trim().toUpperCase();
  if (!/^[A-Z0-9_]{3,30}$/.test(s)) throw new Error(`Invalid symbol: ${s}`);
  return s;
}
function binanceSymbol(tabdealSymbol) { return String(tabdealSymbol).toUpperCase().replace(/[_-]/g, ""); }
function tabdealParam(s) { return s.includes("_") ? `tabdealSymbol=${encodeURIComponent(s)}` : `symbol=${encodeURIComponent(s)}`; }
async function getJson(url, timeout = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "TabdealMarketScanner/5.0" }, signal: controller.signal });
    const raw = await res.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = raw.slice(0, 1000); }
    return { ok: res.ok, status: res.status, data };
  } finally { clearTimeout(timer); }
}
async function tabdeal(path, timeout = 12000) { return getJson(`${TABDEAL_API}/${path}`, timeout); }
function levels(rows) {
  return (Array.isArray(rows) ? rows : []).map(x => ({ price: Number(x?.[0]), qty: Number(x?.[1]) }))
    .filter(x => Number.isFinite(x.price) && Number.isFinite(x.qty) && x.price > 0 && x.qty > 0);
}
function analyzeBook(symbol, book, time = new Date().toISOString()) {
  const bids = levels(book?.bids), asks = levels(book?.asks);
  if (!bids.length || !asks.length) throw new Error("Invalid or empty order book");
  const bidValue = bids.reduce((s, x) => s + x.price * x.qty, 0);
  const askValue = asks.reduce((s, x) => s + x.price * x.qty, 0);
  const bestBid = Math.max(...bids.map(x => x.price)), bestAsk = Math.min(...asks.map(x => x.price));
  const midPrice = (bestBid + bestAsk) / 2;
  const imbalanceValue = (bidValue + askValue) ? (bidValue - askValue) / (bidValue + askValue) : 0;
  return { ok: true, symbol, time, bestBid, bestAsk, midPrice,
    spreadPercent: midPrice ? (bestAsk - bestBid) / midPrice * 100 : null,
    bidBaseQty: bids.reduce((s, x) => s + x.qty, 0), askBaseQty: asks.reduce((s, x) => s + x.qty, 0),
    bidQuoteValue: bidValue, askQuoteValue: askValue, imbalanceValue,
    bias: imbalanceValue > .15 ? "BUY_STRONG" : imbalanceValue < -.15 ? "SELL_STRONG" : "BALANCED",
    largestBidWall: bids.sort((a,b) => b.price*b.qty-a.price*a.qty)[0],
    largestAskWall: asks.sort((a,b) => b.price*b.qty-a.price*a.qty)[0] };
}
async function snapshot(symbol, limit = 20) {
  const r = await tabdeal(`depth?${tabdealParam(symbol)}&limit=${limit}`);
  if (!r.ok) return { ok: false, symbol, status: r.status, error: r.data };
  try { return analyzeBook(symbol, r.data); } catch (e) { return { ok: false, symbol, error: e.message }; }
}
async function persist(env, key, value, ttl = 7 * 86400) {
  if (!env.SCANNER_KV) return false;
  await env.SCANNER_KV.put(key, JSON.stringify(value), { expirationTtl: ttl });
  return true;
}
async function getTabdealMarkets() {
  const r = await tabdeal("exchangeInfo");
  if (!r.ok) throw new Error(`Tabdeal exchangeInfo failed (${r.status})`);
  const all = Array.isArray(r.data) ? r.data : r.data?.symbols || r.data?.data || [];
  return all.filter(m => {
    const s = String(m.symbol || "").toUpperCase();
    const q = String(m.quoteAsset || m.quoteCurrency || "").toUpperCase();
    return (q === "USDT" || s.endsWith("USDT") || s.endsWith("_USDT")) && (!m.status || String(m.status).toUpperCase() === "TRADING");
  }).map(m => String(m.symbol).toUpperCase());
}
async function getGlobalTickers() {
  const failures = [];
  // Binance is attempted first; some Worker egress regions receive HTTP 403.
  for (const url of [`${BINANCE_API}/ticker/24hr`, `https://data-api.binance.vision/api/v3/ticker/24hr`]) {
    const r = await getJson(url, 12000);
    if (r.ok && Array.isArray(r.data)) return { source: url.includes("data-api") ? "Binance public market data (data-api)" : "Binance public spot 24h ticker", rows: r.data };
    failures.push({ provider: url.includes("data-api") ? "Binance data-api" : "Binance", status: r.status, error: r.data });
  }
  // Bybit public spot ticker fallback. turnover24h is quote-currency turnover (USDT for *USDT pairs).
  const b = await getJson(`${BYBIT_API}/tickers?category=spot`, 15000);
  const list = b.data?.result?.list;
  if (b.ok && b.data?.retCode === 0 && Array.isArray(list)) {
    const rows = list.map(x => ({ symbol: x.symbol, quoteVolume: x.turnover24h, lastPrice: x.lastPrice,
      priceChangePercent: Number(x.price24hPcnt) * 100, count: null, highPrice: x.highPrice24h, lowPrice: x.lowPrice24h }));
    return { source: "Bybit public spot 24h ticker (fallback; quote turnover in quote asset)", rows };
  }
  failures.push({ provider: "Bybit", status: b.status, error: b.data });
  throw new Error(`Global 24h ticker unavailable from all providers: ${JSON.stringify(failures)}`);
}
function mapTicker(row) {
  const qv = Number(row.quoteVolume), last = Number(row.lastPrice), change = Number(row.priceChangePercent);
  if (!Number.isFinite(qv) || !Number.isFinite(last) || !Number.isFinite(change)) return null;
  return { globalSymbol: row.symbol, globalQuoteVolumeUSDT: qv, globalLastPrice: last, globalChange24hPct: change,
    globalTradeCount24h: Number(row.count) || null, globalHigh24h: Number(row.highPrice) || null, globalLow24h: Number(row.lowPrice) || null };
}
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length); let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) { const i = next++; if (i >= items.length) return; try { results[i] = await fn(items[i], i); } catch (e) { results[i] = { ok: false, error: e.message }; } }
  });
  await Promise.all(workers); return results;
}
function pct(a, b) { return b ? (a / b - 1) * 100 : 0; }
function candleMetrics(rows) {
  if (!Array.isArray(rows) || rows.length < 12) throw new Error("Insufficient candle history");
  const c = rows.map(x => ({ openTime: Number(x[0]), open: Number(x[1]), high: Number(x[2]), low: Number(x[3]), close: Number(x[4]), volume: Number(x[5]), closeTime: Number(x[6]), quoteVolume: Number(x[7]) }));
  const closed = c.slice(0, -1); // ignore the still-forming candle
  if (closed.length < 10) throw new Error("Insufficient closed candles");
  const last = closed[closed.length - 1], prev3 = closed[closed.length - 4], prev8 = closed.slice(-9, -1);
  const avgQuote = prev8.reduce((s, x) => s + x.quoteVolume, 0) / Math.max(1, prev8.length);
  const volumeRatio = avgQuote ? last.quoteVolume / avgQuote : 0;
  const high20 = Math.max(...closed.slice(-21, -1).map(x => x.high));
  return { lastClosedAt: new Date(last.closeTime).toISOString(), close: last.close,
    change45mPct: pct(last.close, prev3.close), change15mPct: pct(last.close, closed[closed.length - 2].close),
    volumeRatio15m: volumeRatio, last15mQuoteVolumeUSDT: last.quoteVolume,
    prior20High: high20, breakout20: last.close > high20 };
}
async function getKlines(symbol, interval = "15m", limit = 30) {
  const r = await getJson(`${BINANCE_API}/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`, 10000);
  if (r.ok && Array.isArray(r.data)) return { ok: true, rows: r.data, source: "Binance spot klines" };
  const bybitInterval = interval === "15m" ? "15" : interval === "1h" ? "60" : interval;
  const b = await getJson(`${BYBIT_API}/kline?category=spot&symbol=${encodeURIComponent(symbol)}&interval=${bybitInterval}&limit=${limit}`, 12000);
  const raw = b.data?.result?.list;
  if (b.ok && b.data?.retCode === 0 && Array.isArray(raw)) {
    // Bybit returns newest first: convert to Binance-compatible rows, oldest first.
    const rows = raw.slice().reverse().map(x => [Number(x[0]), x[1], x[2], x[3], x[4], x[5], Number(x[0]) + 15*60*1000 - 1, x[6]]);
    return { ok: true, rows, source: "Bybit public spot klines (fallback)" };
  }
  return { ok: false, status: r.status || b.status, error: { binance: r.data, bybit: b.data } };
}
function technicalScore(t) {
  const momentum = Math.max(-10, Math.min(10, t.change45mPct * 2));
  const impulse = Math.max(0, Math.min(8, (t.volumeRatio15m - 1) * 4));
  const breakout = t.breakout20 ? 5 : 0;
  const trend = t.globalChange24hPct > 0 ? 2 : -2;
  return Number((momentum + impulse + breakout + trend).toFixed(3));
}
async function runScan(env, { persistResult = true, depthCount = 10 } = {}) {
  const startedAt = new Date().toISOString();
  const tabdealSymbols = await getTabdealMarkets();
  const global = await getGlobalTickers();
  const globalMap = new Map(global.rows.map(x => [String(x.symbol || "").toUpperCase(), x]));
  const matched = tabdealSymbols.map(s => {
    const g = globalMap.get(binanceSymbol(s));
    const t = g && mapTicker(g);
    return t ? { tabdealSymbol: s, ...t } : null;
  }).filter(Boolean).sort((a,b) => b.globalQuoteVolumeUSDT - a.globalQuoteVolumeUSDT);
  const top100 = matched.slice(0, 100);
  const technical = await mapLimit(top100, 8, async item => {
    const r = await getKlines(item.globalSymbol, "15m", 30);
    if (!r.ok) return { ...item, technicalOk: false, technicalError: `Klines HTTP ${r.status}` };
    try {
      const metrics = candleMetrics(r.rows);
      return { ...item, ...metrics, technicalOk: true, technicalScore: technicalScore({ ...metrics, globalChange24hPct: item.globalChange24hPct }) };
    } catch (e) { return { ...item, technicalOk: false, technicalError: e.message }; }
  });
  const scored = technical.filter(x => x.technicalOk).sort((a,b) => b.technicalScore - a.technicalScore || b.globalQuoteVolumeUSDT - a.globalQuoteVolumeUSDT);
  const shortlist10 = scored.slice(0, 10);
  const depthResults = await mapLimit(shortlist10.slice(0, Math.min(depthCount, 10)), 4, async x => snapshot(x.tabdealSymbol, 20));
  const depthMap = new Map(depthResults.map(x => [x.symbol, x]));
  const candidates = shortlist10.map(x => {
    const d = depthMap.get(x.tabdealSymbol);
    const depthAdj = d?.ok ? Math.max(-3, Math.min(3, d.imbalanceValue * 20)) : 0;
    const finalScore = Number((x.technicalScore + depthAdj).toFixed(3));
    const direction = finalScore >= 5 && x.change45mPct > 0 ? "BULLISH_CANDIDATE" : finalScore <= -3 && x.change45mPct < 0 ? "BEARISH" : "WATCH";
    return { ...x, depth: d || { ok: false, error: "Not checked" }, depthAdjustment: depthAdj, finalScore, direction,
      tradeFlowStatus: "NOT_AVAILABLE_OR_NOT_CHECKED", note: "Global volume is Binance spot volume, not Tabdeal volume." };
  }).sort((a,b) => b.finalScore - a.finalScore);
  const bullish = candidates.filter(x => x.direction === "BULLISH_CANDIDATE").slice(0, 5);
  const result = { ok: true, version: "stage5", startedAt, completedAt: new Date().toISOString(),
    universe: { tabdealUsdtMarkets: tabdealSymbols.length, globalTickerRows: global.rows.length, matchedMarkets: matched.length,
      rankedBy: "Binance global spot 24h quoteVolumeUSDT; intersection with active Tabdeal USDT spot markets", globalVolumeSource: global.source, candleSource: "Binance primary; Bybit fallback" },
    top100: top100.map((x,i) => ({ rank: i+1, ...x })),
    technicalCoverage: { requested: top100.length, successful: technical.filter(x => x.technicalOk).length, failed: technical.filter(x => !x.technicalOk).length },
    shortlist10: candidates, topBullishCandidates: bullish,
    limitations: ["Global 24h volume is a proxy, not Tabdeal-specific volume.", "Global ticker provider may be Binance or Bybit fallback; inspect universe.globalVolumeSource.", "Tabdeal public trades endpoint previously returned HTTP 403; no trade-flow signal is claimed.", "Signals are research candidates only; no orders are placed." ] };
  if (persistResult && env.SCANNER_KV) {
    await persist(env, `scan:${Date.now()}`, result, 7 * 86400);
    await persist(env, "scan:latest", result, 7 * 86400);
    for (const d of depthResults) if (d.ok) await persist(env, `snap:${d.symbol}:${Date.now()}`, d, 7 * 86400);
  }
  return result;
}
async function getHistory(env, symbol, limit) {
  if (!env.SCANNER_KV) return { ok: false, error: "KV binding SCANNER_KV is not configured" };
  const listed = await env.SCANNER_KV.list({ prefix: `snap:${symbol}:`, limit: 1000 });
  const values = await Promise.all(listed.keys.map(k => env.SCANNER_KV.get(k.name, "json")));
  return { ok: true, symbol, count: values.filter(Boolean).length,
    snapshots: values.filter(Boolean).sort((a,b) => a.time.localeCompare(b.time)).slice(-limit) };
}
async function testTrades(symbol, limit) {
  const r = await tabdeal(`trades?${tabdealParam(symbol)}&limit=${limit}`, 15000);
  if (!r.ok) return { ok: false, symbol, status: r.status, error: r.data, source: "Tabdeal public spot trades REST" };
  const rows = Array.isArray(r.data) ? r.data : r.data?.trades || r.data?.data || [];
  const trades = rows.map(t => ({ price: Number(t.price), qty: Number(t.qty), quoteQty: Number(t.quoteQty ?? Number(t.price)*Number(t.qty)), time: Number(t.time), isBuyerMaker: Boolean(t.isBuyerMaker) }))
    .filter(t => Number.isFinite(t.price) && Number.isFinite(t.qty) && Number.isFinite(t.time));
  const buy = trades.filter(t => !t.isBuyerMaker), sell = trades.filter(t => t.isBuyerMaker);
  const sum = a => a.reduce((s,t) => s + (Number.isFinite(t.quoteQty) ? t.quoteQty : t.price*t.qty), 0);
  return { ok: true, symbol, source: "Tabdeal public spot trades REST", sampleCount: trades.length,
    sampleQuoteVolume: sum(trades), buyAggressorQuoteVolume: sum(buy), sellAggressorQuoteVolume: sum(sell),
    note: "Recent sample only; not 24-hour volume." };
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url), path = u.pathname.replace(/\/+$/, "") || "/";
    try {
      if (request.method !== "GET") return out({ ok:false, error:"GET only" }, 405);
      if (path === "/ping") return out({ ok:true, time:new Date().toISOString() });
      if (path === "/markets") {
        const markets = await getTabdealMarkets();
        return out({ ok:true, totalMarkets:markets.length, usdtCount:markets.length, markets, time:new Date().toISOString() });
      }
      if (path === "/depth-analysis") {
        const s = cleanSymbol(u.searchParams.get("symbol") || "BTCUSDT");
        const r = await snapshot(s, Math.min(100, Math.max(5, Number(u.searchParams.get("limit")) || 20)));
        return out(r, r.ok ? 200 : 502);
      }
      if (path === "/collect") {
        const symbols = [...new Set((u.searchParams.get("symbols") || "BTCUSDT,ETHUSDT").split(",").map(cleanSymbol))].slice(0,10);
        const results = await mapLimit(symbols, 3, async s => snapshot(s, 20));
        let saved = 0;
        for (const r of results) if (r.ok && await persist(env, `snap:${r.symbol}:${Date.now()}`, r)) saved++;
        return out({ ok:results.some(x=>x.ok), requested:symbols.length, saved, storageConfigured:Boolean(env.SCANNER_KV), results });
      }
      if (path === "/history") {
        const s = cleanSymbol(u.searchParams.get("symbol") || "BTCUSDT"), n = Math.min(200, Math.max(1, Number(u.searchParams.get("limit")) || 30));
        const r = await getHistory(env, s, n); return out(r, r.ok ? 200 : 503);
      }
      if (path === "/trade-test" || path === "/volume-sample") {
        const s = cleanSymbol(u.searchParams.get("symbol") || "BTCUSDT"), n = Math.min(1000, Math.max(1, Number(u.searchParams.get("limit")) || 1000));
        const r = await testTrades(s,n); return out({ ...r, volumeMeaning:"Recent returned sample only; NOT 24-hour volume." }, r.ok ? 200 : 502);
      }
      if (path === "/scan" || path === "/scan-now") {
        const r = await runScan(env, { persistResult:true, depthCount:10 }); return out(r, r.ok ? 200 : 502);
      }
      if (path === "/latest-scan") {
        if (!env.SCANNER_KV) return out({ ok:false, error:"KV binding missing" },503);
        const r = await env.SCANNER_KV.get("scan:latest", "json"); return out(r || { ok:false, error:"No scan saved yet. Open /scan first." }, r ? 200 : 404);
      }
      return out({ name:"Tabdeal Market Scanner", stage:"stage5 global-volume + Tabdeal-depth scanner", tradingEnabled:false,
        storageConfigured:Boolean(env.SCANNER_KV), endpoints:["/markets","/scan","/latest-scan","/depth-analysis?symbol=BTCUSDT","/collect?symbols=BTCUSDT,ETHUSDT","/history?symbol=BTCUSDT&limit=30","/trade-test?symbol=BTCUSDT&limit=1000"],
        schedule:"Every 5 minutes: rank all matched Tabdeal USDT spot markets by global 24h volume, analyze 15m candles for top 100, verify top 10 with Tabdeal depth." });
    } catch(e) { return out({ ok:false, error:e?.name === "AbortError" ? "Upstream timeout" : e.message, time:new Date().toISOString() }, 502); }
  },
  async scheduled(event, env, ctx) {
    if (!env.SCANNER_KV) return;
    ctx.waitUntil(runScan(env, { persistResult:true, depthCount:10 }));
  }
};
