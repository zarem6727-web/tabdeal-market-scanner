const TABDEAL_API = "https://api1.tabdeal.org/r/api/v1";
const BINANCE_API = "https://api.binance.com/api/v3";
const BYBIT_API = "https://api.bybit.com/v5/market";
const COINPAPRIKA_API = "https://api.coinpaprika.com/v1";
const OKX_API = "https://www.okx.com/api/v5/market";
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
async function getGlobalTickers(env) {
  const cacheKey = "okx:global-spot-tickers:v1";
  const attemptKey = "okx:global-spot-tickers:last-attempt";
  const now = Date.now();
  let cached = null;
  if (env.SCANNER_KV) {
    try { cached = await env.SCANNER_KV.get(cacheKey, "json"); } catch (_) {}
    // Reuse a recent successful snapshot instead of requesting the full OKX
    // ticker catalogue on every five-minute scan.
    if (cached?.rows?.length && Number.isFinite(Date.parse(cached.fetchedAt)) && now - Date.parse(cached.fetchedAt) <= 5 * 60 * 1000) {
      return { ...cached, cacheStatus: "FRESH_KV_CACHE", cacheAgeSeconds: Math.max(0, Math.round((now-Date.parse(cached.fetchedAt))/1000)) };
    }
    // Prevent repeated manual requests / overlapping cron invocations from
    // hammering OKX. A cached snapshot may still be used below.
    try {
      const lastAttempt = Number(await env.SCANNER_KV.get(attemptKey));
      if (Number.isFinite(lastAttempt) && lastAttempt > 0 && now - lastAttempt < 60 * 1000) {
        if (cached?.rows?.length && now - Date.parse(cached.fetchedAt || 0) <= 60 * 60 * 1000) {
          return { ...cached, cacheStatus: "COOLDOWN_FALLBACK", cacheAgeSeconds: Math.max(0, Math.round((now-Date.parse(cached.fetchedAt))/1000)), liveRequestSkipped: true };
        }
        throw new Error("OKX ticker request throttled locally; no cached snapshot is available yet");
      }
      await env.SCANNER_KV.put(attemptKey, String(now), { expirationTtl: 120 });
    } catch (e) {
      if (String(e?.message || "").includes("throttled locally")) throw e;
      // KV failures should not prevent a live public-data request.
    }
  }

  // OKX public SPOT tickers; volCcy24h is quote-currency turnover (USDT),
  // not Tabdeal volume. Cache the successful response for reuse.
  const r = await getJson(`${OKX_API}/tickers?instType=SPOT`, 20000);
  const data = r.data?.data;
  if (r.ok && r.data?.code === "0" && Array.isArray(data)) {
    const rows = data.map(x => {
      const m = String(x.instId || "").match(/^([A-Z0-9]+)-USDT$/);
      if (!m) return null;
      const last = Number(x.last), open = Number(x.open24h), quoteVolume = Number(x.volCcy24h);
      return { symbol: m[1], coinId: null, name: m[1], quoteVolume,
        lastPrice: last, priceChangePercent: open > 0 ? (last / open - 1) * 100 : NaN,
        marketCap: null, rank: null, globalPair: x.instId };
    }).filter(x => x && Number.isFinite(x.quoteVolume) && x.quoteVolume >= 0 && Number.isFinite(x.lastPrice) && x.lastPrice > 0 && Number.isFinite(x.priceChangePercent));
    const result = { source: "OKX public SPOT USDT tickers; volCcy24h quote turnover in USDT (not Tabdeal volume)", rows, fetchedAt: new Date().toISOString(), cacheStatus: "LIVE" };
    if (env.SCANNER_KV) {
      try { await env.SCANNER_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 2 * 86400 }); } catch (_) {}
    }
    return result;
  }

  const err = `OKX global spot tickers unavailable (${r.status}): ${JSON.stringify(r.data).slice(0,700)}`;
  // On rate-limit / temporary upstream failure, use only a previously
  // successful snapshot no older than one hour. The response labels its age.
  if (cached?.rows?.length) {
    const ageMs = now - Date.parse(cached.fetchedAt || 0);
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= 60 * 60 * 1000) {
      return { ...cached, cacheStatus: "STALE_FALLBACK", cacheAgeSeconds: Math.round(ageMs/1000), liveError: err };
    }
  }
  throw new Error(`${err}; no valid OKX ticker cache (maximum age 60 minutes)`);
}

function mapTicker(row) {
  const qv = Number(row.quoteVolume), last = Number(row.lastPrice), change = Number(row.priceChangePercent);
  if (!Number.isFinite(qv) || !Number.isFinite(last) || !Number.isFinite(change)) return null;
  return { globalSymbol: `${String(row.symbol).toUpperCase()}USDT`, globalAssetSymbol: String(row.symbol).toUpperCase(),
    globalCoinId: row.coinId || null, globalName: row.name || null, globalPair: row.globalPair || null, globalQuoteVolumeUSD: qv,
    globalLastPriceUSD: last, globalChange24hPct: change, globalMarketCapUSD: Number(row.marketCap) || null,
    globalRank: Number(row.rank) || null };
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
  const instId = symbol.replace(/([A-Z0-9]+)USDT$/i, "$1-USDT");
  const r = await getJson(`${OKX_API}/candles?instId=${encodeURIComponent(instId)}&bar=${interval}&limit=${limit}`, 12000);
  const raw = r.data?.data;
  if (r.ok && r.data?.code === "0" && Array.isArray(raw) && raw.length >= 12) {
    // OKX returns newest first; keep confirm flag and normalize to oldest-first.
    const duration = interval === "5m" ? 5*60*1000 : 15*60*1000;
    const rows = raw.slice().reverse().map(x => [Number(x[0]), x[1], x[2], x[3], x[4], x[5], Number(x[0]) + duration - 1, x[7] ?? x[6], x[8]]);
    return { ok: true, rows, source: `OKX public spot ${interval} candles`, fetchedAt: new Date().toISOString() };
  }
  return { ok: false, status: r.status, error: r.data };
}
async function getCachedKlines(env, symbol, interval, limit=30) {
  const key = `candles:${interval}:${symbol}`;
  const live = await getKlines(symbol, interval, limit);
  if (live.ok) {
    if (env.SCANNER_KV) await persist(env, key, { ...live, cachedAt: new Date().toISOString() }, 2*86400);
    return { ...live, freshness: "LIVE", stale: false };
  }
  if (env.SCANNER_KV) {
    const cached = await env.SCANNER_KV.get(key, "json");
    if (cached?.rows?.length) {
      const ageMs = Date.now() - Date.parse(cached.fetchedAt || cached.cachedAt || 0);
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= 30*60*1000) {
        return { ...cached, ok: true, freshness: "STALE_FALLBACK", stale: true, ageMinutes: Math.round(ageMs/60000), liveError: live.error || live.status };
      }
    }
  }
  return { ...live, freshness: "UNAVAILABLE", stale: false };
}
function candleMomentum(rows, intervalMinutes) {
  if (!Array.isArray(rows) || rows.length < 12) throw new Error("Insufficient candle history");
  const parsed = rows.map(x => ({ openTime:Number(x[0]), high:Number(x[2]), close:Number(x[4]), closeTime:Number(x[6]), quoteVolume:Number(x[7]) || 0, confirmed:String(x[8]) === "1" }));
  const closed = parsed.filter(x => x.confirmed || x.closeTime < Date.now());
  if (closed.length < 10) throw new Error("Insufficient closed candles");
  const last = closed.at(-1), prev = closed.at(-2), prev3 = closed.at(-4);
  const prior = closed.slice(-9,-1), avgQuote = prior.reduce((a,x)=>a+x.quoteVolume,0)/Math.max(1,prior.length);
  const priorHigh = Math.max(...closed.slice(-21,-1).map(x=>x.high));
  return { lastClosedAt:new Date(last.closeTime).toISOString(), close:last.close,
    changePct: pct(last.close,prev.close), change3BarsPct:pct(last.close,prev3.close),
    volumeRatio:avgQuote ? last.quoteVolume/avgQuote : 0, lastQuoteVolume:last.quoteVolume,
    prior20High:priorHigh, breakout20:last.close>priorHigh, intervalMinutes };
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
  const global = await getGlobalTickers(env);
  const byAsset = new Map();
  for (const row of global.rows) {
    const sym = String(row.symbol || "").toUpperCase(); if (!sym) continue;
    const old = byAsset.get(sym); if (old) old.ambiguous = true; else byAsset.set(sym, { ...row, ambiguous:false });
  }
  const matched = tabdealSymbols.map(s => {
    const asset = s.replace(/[_-]?USDT$/i, "").toUpperCase();
    const g = byAsset.get(asset), t = g && !g.ambiguous ? mapTicker(g) : null;
    return t ? { tabdealSymbol:s, ...t } : null;
  }).filter(Boolean).sort((a,b)=>b.globalQuoteVolumeUSD-a.globalQuoteVolumeUSD);
  const top100 = matched.slice(0,100);
  // Exclude obvious stablecoins from momentum candidates, but retain them in the ranked universe.
  const stable = new Set(["USDT","USDC","BUSD","FDUSD","TUSD","DAI","USDE","USDP","PYUSD","USDD","EURC"]);
  const eligible = top100.filter(x => !stable.has(x.globalAssetSymbol));
  // One upstream candle request at a time with a deliberate pause to reduce OKX rate-limit errors.
  const shortlist10 = [];
  for (let i=0; i<Math.min(10,eligible.length); i++) {
    const x = eligible[i];
    const k15 = await getCachedKlines(env,x.tabdealSymbol,"15m",30);
    await new Promise(r=>setTimeout(r,650));
    const k5 = await getCachedKlines(env,x.tabdealSymbol,"5m",30);
    let metrics15=null, metrics5=null, technicalError=null;
    try {
      if (!k15.ok || !k5.ok) throw new Error(`Candle data unavailable (15m:${k15.freshness||"unknown"}, 5m:${k5.freshness||"unknown"})`);
      metrics15=candleMomentum(k15.rows,15); metrics5=candleMomentum(k5.rows,5);
    } catch(e) { technicalError=e.message; }
    const technicalOk=!!(metrics15 && metrics5);
    const base={...x,rankByGlobalVolume:i+1,technicalOk,
      technicalStatus:technicalOk?(k15.stale||k5.stale?"STALE_FALLBACK":"OK") : "CANDLE_FEED_UNAVAILABLE",
      candle15mFreshness:k15.freshness||"UNAVAILABLE", candle5mFreshness:k5.freshness||"UNAVAILABLE",
      candle15mAgeMinutes:k15.ageMinutes??0,candle5mAgeMinutes:k5.ageMinutes??0,
      candleSource:"OKX public SPOT candles", metrics15m:metrics15,metrics5m:metrics5,
      technicalError, technicalScore:technicalOk?Number((Math.max(-10,Math.min(10,metrics15.change3BarsPct*2)) + Math.max(-5,Math.min(5,metrics5.change3BarsPct*2)) + Math.max(0,Math.min(6,(metrics15.volumeRatio-1)*3)) + (metrics15.breakout20?5:0) + (x.globalChange24hPct>0?1:-1)).toFixed(3)):null};
    shortlist10.push(base);
  }
  const depthResults=await mapLimit(shortlist10.slice(0,Math.min(depthCount,10)),3,async x=>snapshot(x.tabdealSymbol,20));
  const depthMap=new Map(depthResults.map(x=>[x.symbol,x]));
  const candidates=shortlist10.map(x=>{
    const d=depthMap.get(x.tabdealSymbol);
    const depthAdj=d?.ok?Math.max(-3,Math.min(3,d.imbalanceValue*20)):null;
    const freshLive=x.candle15mFreshness==="LIVE" && x.candle5mFreshness==="LIVE";
    const finalScore=x.technicalOk && freshLive && depthAdj!==null?Number((x.technicalScore+depthAdj).toFixed(3)):null;
    let direction="WATCH";
    if(finalScore!==null && finalScore>=8 && x.metrics15m.change3BarsPct>0 && x.metrics5m.change3BarsPct>0 && x.metrics15m.volumeRatio>=1.2 && depthAdj>0) direction="BULLISH_CANDIDATE";
    else if(finalScore!==null && finalScore<=-8 && x.metrics15m.change3BarsPct<0 && x.metrics5m.change3BarsPct<0 && depthAdj<0) direction="BEARISH_CANDIDATE";
    return {...x,depth:d||{ok:false,error:"Not checked"},depthAdjustment:depthAdj,finalScore,direction,
      tradeFlowStatus:"NOT_AVAILABLE_OR_NOT_CHECKED",
      note:"OKX volume is external exchange USDT spot turnover, not Tabdeal volume. Order-book depth is not executed trade flow."};
  }).sort((a,b)=>(b.finalScore??-Infinity)-(a.finalScore??-Infinity));
  const bullish=candidates.filter(x=>x.direction==="BULLISH_CANDIDATE").slice(0,5);
  const result={ok:true,version:"stage5.4.1",startedAt,completedAt:new Date().toISOString(),
    universe:{tabdealUsdtMarkets:tabdealSymbols.length,globalTickerRows:global.rows.length,matchedMarkets:matched.length,unmatchedMarkets:tabdealSymbols.length-matched.length,
      ambiguousGlobalSymbols:[...byAsset.entries()].filter(([,v])=>v.ambiguous).map(([k])=>k),
      rankedBy:"OKX external SPOT USDT 24h quote turnover; matched by unique base-asset symbol with active Tabdeal USDT spot markets",
      globalVolumeSource:global.source,globalTickerDataStatus:global.cacheStatus||"UNKNOWN",globalTickerCacheAgeSeconds:global.cacheAgeSeconds??0,globalTickerLiveError:global.liveError||null,candleSource:"OKX public SPOT 15m and 5m candles for top 10 non-stablecoin candidates"},
    top100:top100.map((x,i)=>({rank:i+1,...x})),
    candidateFilters:{stablecoinsExcluded:[...stable],eligibleCount:eligible.length,requested:Math.min(10,eligible.length)},
    technicalCoverage:{requested:shortlist10.length,successful:shortlist10.filter(x=>x.technicalOk).length,failed:shortlist10.filter(x=>!x.technicalOk).length,staleFallback:shortlist10.filter(x=>x.technicalOk&&(x.candle15mFreshness!=="LIVE"||x.candle5mFreshness!=="LIVE")).length,method:"Sequential requests with 650ms pause; KV fallback only when cached candles are <=30 minutes old. Stale data never generates a signal."},
    shortlist10:candidates,topBullishCandidates:bullish,
    limitations:["Global 24h volume is OKX external spot USDT turnover, not Tabdeal-specific volume.","OKX public ticker and candle availability / rate limits may affect coverage; ticker snapshots are cached in KV for up to 60 minutes during temporary failures.","Cached candle fallback is limited to 30 minutes and is WATCH-only.","Tabdeal public trades endpoint previously returned HTTP 403; no trade-flow signal is claimed.","Depth represents resting orders and can change; it is not executed volume.","Signals are research candidates only; no orders are placed."]};
  if(persistResult&&env.SCANNER_KV){await persist(env,`scan:${Date.now()}`,result,7*86400);await persist(env,"scan:latest",result,7*86400);for(const d of depthResults)if(d.ok)await persist(env,`snap:${d.symbol}:${Date.now()}`,d,7*86400);}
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
      return out({ name:"Tabdeal Market Scanner", stage:"stage5.4.1 OKX ticker KV cache + dual-timeframe + Tabdeal-depth scanner", tradingEnabled:false,
        storageConfigured:Boolean(env.SCANNER_KV), endpoints:["/markets","/scan","/latest-scan","/depth-analysis?symbol=BTCUSDT","/collect?symbols=BTCUSDT,ETHUSDT","/history?symbol=BTCUSDT&limit=30","/trade-test?symbol=BTCUSDT&limit=1000"],
        schedule:"Every 5 minutes: rank matched Tabdeal USDT spot markets by OKX external 24h USDT turnover, analyze 15m and 5m candles for top 10 non-stablecoins, verify with Tabdeal depth." });
    } catch(e) { return out({ ok:false, error:e?.name === "AbortError" ? "Upstream timeout" : e.message, time:new Date().toISOString() }, 502); }
  },
  async scheduled(event, env, ctx) {
    if (!env.SCANNER_KV) return;
    ctx.waitUntil(runScan(env, { persistResult:true, depthCount:10 }));
  }
};
