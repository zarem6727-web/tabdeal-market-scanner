
const API = "https://api1.tabdeal.org/r/api/v1";
const H = { "content-type": "application/json; charset=utf-8" };

function response(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: H });
}
function symbol(v) {
  const s = String(v || "").trim().toUpperCase();
  if (!/^[A-Z0-9_]{3,30}$/.test(s)) throw new Error(`Invalid symbol: ${s}`);
  return s;
}
function symParam(s) {
  return s.includes("_") ? `tabdealSymbol=${encodeURIComponent(s)}` : `symbol=${encodeURIComponent(s)}`;
}
async function api(path, timeout = 12000) {
  const c = new AbortController(), timer = setTimeout(() => c.abort(), timeout);
  try {
    const r = await fetch(`${API}/${path}`, { headers: { accept: "application/json" }, signal: c.signal });
    const raw = await r.text();
    let data; try { data = JSON.parse(raw); } catch { data = raw.slice(0, 1500); }
    return { ok: r.ok, status: r.status, data };
  } finally { clearTimeout(timer); }
}
function validLevels(a) {
  return (Array.isArray(a) ? a : []).map(x => ({ price: Number(x?.[0]), qty: Number(x?.[1]) }))
    .filter(x => Number.isFinite(x.price) && Number.isFinite(x.qty) && x.price > 0 && x.qty > 0);
}
function analyze(symbolName, book, time) {
  const bids = validLevels(book?.bids), asks = validLevels(book?.asks);
  if (!bids.length || !asks.length) throw new Error("Invalid or empty order book");
  const bq = bids.reduce((s, x) => s + x.qty, 0), aq = asks.reduce((s, x) => s + x.qty, 0);
  const bv = bids.reduce((s, x) => s + x.price * x.qty, 0), av = asks.reduce((s, x) => s + x.price * x.qty, 0);
  const bestBid = Math.max(...bids.map(x => x.price)), bestAsk = Math.min(...asks.map(x => x.price));
  const mid = (bestBid + bestAsk) / 2;
  return {
    symbol: symbolName, time, bestBid, bestAsk, midPrice: mid,
    spreadPercent: mid ? (bestAsk - bestBid) / mid * 100 : null,
    bidBaseQty: bq, askBaseQty: aq, bidQuoteValue: bv, askQuoteValue: av,
    imbalanceQty: (bq + aq) ? (bq - aq) / (bq + aq) : 0,
    imbalanceValue: (bv + av) ? (bv - av) / (bv + av) : 0,
    bias: (bv + av) && (bv - av) / (bv + av) > 0.15 ? "BUY_STRONG" :
      (bv + av) && (bv - av) / (bv + av) < -0.15 ? "SELL_STRONG" : "BALANCED",
    largestBidWall: [...bids].sort((x,y) => y.price*y.qty - x.price*x.qty)[0],
    largestAskWall: [...asks].sort((x,y) => y.price*y.qty - x.price*x.qty)[0]
  };
}
async function takeSnapshot(s, limit = 20) {
  const p = `depth?${symParam(s)}&limit=${limit}`, r = await api(p);
  if (!r.ok) return { symbol: s, ok: false, status: r.status, error: r.data };
  try { return { ok: true, ...analyze(s, r.data, new Date().toISOString()) }; }
  catch (e) { return { symbol: s, ok: false, error: e.message }; }
}
async function collect(env, symbols, limit = 20) {
  const at = new Date().toISOString(), results = [];
  for (const s of symbols) {
    const item = await takeSnapshot(s, limit);
    results.push(item);
    if (item.ok && env.SCANNER_KV) {
      const key = `snap:${s}:${Date.now()}:${crypto.randomUUID()}`;
      await env.SCANNER_KV.put(key, JSON.stringify(item), { expirationTtl: 60 * 60 * 24 * 7 });
    }
    // Gentle pacing to avoid bursts against the exchange API.
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return {
    ok: results.some(x => x.ok), collectedAt: at, requested: symbols.length,
    saved: results.filter(x => x.ok && env.SCANNER_KV).length,
    storageConfigured: Boolean(env.SCANNER_KV), results
  };
}

async function recentTrades(s, limit = 1000) {
  const r = await api(`trades?${symParam(s)}&limit=${limit}`, 15000);
  if (!r.ok) return { ok: false, symbol: s, status: r.status, error: r.data, source: "Tabdeal public spot trades REST" };
  const rows = Array.isArray(r.data) ? r.data : r.data?.trades || r.data?.data || [];
  const trades = rows.map(t => ({
    id: t.id, price: Number(t.price), qty: Number(t.qty),
    quoteQty: Number(t.quoteQty ?? (Number(t.price) * Number(t.qty))),
    time: Number(t.time), isBuyerMaker: Boolean(t.isBuyerMaker)
  })).filter(t => Number.isFinite(t.price) && Number.isFinite(t.qty) && Number.isFinite(t.time));
  const buyAggressor = trades.filter(t => !t.isBuyerMaker);
  const sellAggressor = trades.filter(t => t.isBuyerMaker);
  const sum = a => a.reduce((v, t) => v + (Number.isFinite(t.quoteQty) ? t.quoteQty : t.price*t.qty), 0);
  const times = trades.map(t => t.time).sort((a,b) => a-b);
  return {
    ok: true, symbol: s, source: "Tabdeal public spot trades REST",
    sampleCount: trades.length, requestedLimit: limit,
    oldestTradeTime: times.length ? new Date(times[0]).toISOString() : null,
    newestTradeTime: times.length ? new Date(times[times.length-1]).toISOString() : null,
    sampleWindowMinutes: times.length > 1 ? (times[times.length-1]-times[0])/60000 : 0,
    sampleQuoteVolume: sum(trades), buyAggressorQuoteVolume: sum(buyAggressor),
    sellAggressorQuoteVolume: sum(sellAggressor),
    buyAggressorCount: buyAggressor.length, sellAggressorCount: sellAggressor.length,
    trades: trades.slice(-Math.min(20, trades.length))
  };
}

async function history(env, s, limit) {
  if (!env.SCANNER_KV) return { ok: false, error: "KV binding SCANNER_KV is not configured." };
  const listed = await env.SCANNER_KV.list({ prefix: `snap:${s}:`, limit: 1000 });
  const values = await Promise.all(listed.keys.map(k => env.SCANNER_KV.get(k.name, "json")));
  return { ok: true, symbol: s, count: values.filter(Boolean).length,
    snapshots: values.filter(Boolean).sort((a,b) => a.time.localeCompare(b.time)).slice(-limit) };
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url), path = u.pathname.replace(/\/+$/, "") || "/";
    const now = new Date().toISOString();
    try {
      if (request.method !== "GET") return response({ ok:false, error:"GET only" }, 405);
      if (path === "/ping") {
        const r = await api("ping"); return response({ ...r, time: now });
      }
      if (path === "/depth-analysis") {
        const s = symbol(u.searchParams.get("symbol") || "BTCUSDT");
        const n = Math.min(100, Math.max(5, Number(u.searchParams.get("limit")) || 20));
        const r = await takeSnapshot(s, n);
        return response(r, r.ok ? 200 : 502);
      }
      if (path === "/collect") {
        const raw = u.searchParams.get("symbols") || "BTCUSDT,ETHUSDT";
        const symbols = [...new Set(raw.split(",").map(symbol))].slice(0, 10);
        const n = Math.min(100, Math.max(5, Number(u.searchParams.get("limit")) || 20));
        const result = await collect(env, symbols, n);
        return response(result, result.ok ? 200 : 502);
      }
      if (path === "/history") {
        const s = symbol(u.searchParams.get("symbol") || "BTCUSDT");
        const n = Math.min(200, Math.max(1, Number(u.searchParams.get("limit")) || 30));
        const result = await history(env, s, n);
        return response(result, result.ok ? 200 : 503);
      }
      if (path === "/trade-test" || path === "/volume-sample") {
        const s = symbol(u.searchParams.get("symbol") || "BTCUSDT");
        const n = Math.min(1000, Math.max(1, Number(u.searchParams.get("limit")) || 1000));
        const result = await recentTrades(s, n);
        return response({ ...result, volumeMeaning: "Only the returned recent-trade sample; NOT 24-hour volume and NOT a ranking metric." }, result.ok ? 200 : 502);
      }
      if (path === "/markets") {
        const r = await api("exchangeInfo");
        if (!r.ok) return response({ ok:false, status:r.status, result:r.data }, 502);
        const all = Array.isArray(r.data) ? r.data : r.data?.symbols || r.data?.data || [];
        const markets = all.filter(m => {
          const s = String(m.symbol || "").toUpperCase(), q = String(m.quoteAsset || m.quoteCurrency || "").toUpperCase();
          return (q === "USDT" || s.endsWith("USDT") || s.endsWith("_USDT")) &&
            (!m.status || String(m.status).toUpperCase() === "TRADING");
        });
        return response({ ok:true, totalMarkets:all.length, usdtCount:markets.length,
          markets:markets.map(m => m.symbol), time:now });
      }
      return response({
        name:"Tabdeal Market Scanner", stage:"snapshot collector",
        tradingEnabled:false, storageConfigured:Boolean(env.SCANNER_KV),
        endpoints:["/markets","/depth-analysis?symbol=BTCUSDT","/collect?symbols=BTCUSDT,ETHUSDT","/history?symbol=BTCUSDT&limit=30","/trade-test?symbol=BTCUSDT&limit=1000"],
        note:"Persistent history and scheduled collection require the SCANNER_KV binding."
      });
    } catch (e) {
      return response({ ok:false, error:e?.name === "AbortError" ? "API timeout" : e.message, time:now }, 502);
    }
  },

  async scheduled(event, env, ctx) {
    if (!env.SCANNER_KV) return;
    const configured = String(env.SCAN_SYMBOLS || "BTCUSDT,ETHUSDT").split(",").map(x => x.trim()).filter(Boolean);
    const symbols = [...new Set(configured.map(symbol))].slice(0, 10);
    ctx.waitUntil(collect(env, symbols, 20));
  }
};
