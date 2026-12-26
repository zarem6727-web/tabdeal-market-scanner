const API = "https://api1.tabdeal.org/r/api/v1";
const HEADERS = { "content-type": "application/json; charset=utf-8" };

function out(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: HEADERS });
}
function symbolOf(v) {
  const s = String(v || "BTCUSDT").trim().toUpperCase();
  if (!/^[A-Z0-9_]{3,30}$/.test(s)) throw new Error("Invalid symbol");
  return s;
}
function symbolQuery(s) {
  return s.includes("_") ? `tabdealSymbol=${encodeURIComponent(s)}` : `symbol=${encodeURIComponent(s)}`;
}
async function get(path, timeout = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const r = await fetch(`${API}/${path}`, {
      headers: { accept: "application/json" },
      signal: controller.signal
    });
    const raw = await r.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = raw.slice(0, 2000); }
    return { ok: r.ok, status: r.status, data };
  } finally { clearTimeout(timer); }
}
function listOf(d) {
  if (Array.isArray(d)) return d;
  return d?.symbols || d?.data?.symbols || d?.data || d?.tickers || [];
}
function isUsdt(m) {
  const s = String(m.symbol || "").toUpperCase();
  const q = String(m.quoteAsset || m.quoteCurrency || "").toUpperCase();
  return (q === "USDT" || s.endsWith("USDT") || s.endsWith("_USDT")) &&
    (!m.status || String(m.status).toUpperCase() === "TRADING");
}
function levels(arr) {
  return (Array.isArray(arr) ? arr : []).map(x => ({
    price: Number(x?.[0]), qty: Number(x?.[1])
  })).filter(x => Number.isFinite(x.price) && Number.isFinite(x.qty) && x.price > 0 && x.qty > 0);
}
function analyzeBook(book) {
  const bids = levels(book?.bids), asks = levels(book?.asks);
  if (!bids.length || !asks.length) throw new Error("Depth response has no valid bid/ask levels");
  const bidQty = bids.reduce((s, x) => s + x.qty, 0);
  const askQty = asks.reduce((s, x) => s + x.qty, 0);
  const bidValue = bids.reduce((s, x) => s + x.price * x.qty, 0);
  const askValue = asks.reduce((s, x) => s + x.price * x.qty, 0);
  const bestBid = Math.max(...bids.map(x => x.price));
  const bestAsk = Math.min(...asks.map(x => x.price));
  const mid = (bestBid + bestAsk) / 2;
  const spread = bestAsk - bestBid;
  const imbalanceQty = (bidQty + askQty) ? (bidQty - askQty) / (bidQty + askQty) : 0;
  const imbalanceValue = (bidValue + askValue) ? (bidValue - askValue) / (bidValue + askValue) : 0;
  const largestBid = [...bids].sort((a, b) => b.price * b.qty - a.price * a.qty)[0];
  const largestAsk = [...asks].sort((a, b) => b.price * b.qty - a.price * a.qty)[0];
  return {
    bestBid, bestAsk, midPrice: mid,
    spread, spreadPercent: mid ? spread / mid * 100 : null,
    bidLevels: bids.length, askLevels: asks.length,
    bidBaseQty: bidQty, askBaseQty: askQty,
    bidQuoteValue: bidValue, askQuoteValue: askValue,
    bidAskImbalanceQty: imbalanceQty,
    bidAskImbalanceValue: imbalanceValue,
    bookBias: imbalanceValue > 0.15 ? "BUY_SIDE_STRONGER" :
      imbalanceValue < -0.15 ? "SELL_SIDE_STRONGER" : "BALANCED",
    largestBidWall: largestBid,
    largestAskWall: largestAsk,
    warning: "Order-book imbalance is a snapshot, not proof of executed buying; spoofing and cancellations can distort it."
  };
}
async function depth(symbol, limit = 20) {
  const path = `depth?${symbolQuery(symbol)}&limit=${limit}`;
  const r = await get(path);
  return { ...r, requestedPath: path };
}

export default {
  async fetch(request) {
    const u = new URL(request.url);
    const path = u.pathname.replace(/\/+$/, "") || "/";
    const time = new Date().toISOString();
    try {
      if (request.method !== "GET") return out({ ok: false, error: "GET only" }, 405);

      if (path === "/ping") {
        const r = await get("ping");
        return out({ ...r, time });
      }

      if (path === "/markets") {
        const page = Math.max(1, Number(u.searchParams.get("page")) || 1);
        const limit = Math.min(50, Math.max(1, Number(u.searchParams.get("limit")) || 20));
        const r = await get("exchangeInfo");
        if (!r.ok) return out({ ok: false, stage: "exchangeInfo", ...r, time }, 502);
        const all = listOf(r.data), markets = all.filter(isUsdt);
        const start = (page - 1) * limit;
        return out({
          ok: true, totalMarkets: all.length, usdtCount: markets.length,
          page, limit, totalPages: Math.ceil(markets.length / limit),
          hasNext: page * limit < markets.length,
          markets: markets.slice(start, start + limit).map(m => ({
            symbol: m.symbol, baseAsset: m.baseAsset || "",
            quoteAsset: m.quoteAsset || m.quoteCurrency || "USDT",
            status: m.status || ""
          })), time
        });
      }

      if (path === "/depth-test" || path === "/depth-analysis") {
        const symbol = symbolOf(u.searchParams.get("symbol"));
        const limit = Math.min(100, Math.max(5, Number(u.searchParams.get("limit")) || 20));
        const r = await depth(symbol, limit);
        if (!r.ok) return out({
          ok: false, endpoint: "depth", symbol, status: r.status,
          result: r.data, requestedPath: r.requestedPath, time
        }, 502);
        if (path === "/depth-test") return out({
          ok: true, endpoint: "depth", symbol, limit,
          status: r.status, result: r.data, time
        });
        return out({
          ok: true, endpoint: "depth-analysis", symbol, limit,
          status: r.status, analysis: analyzeBook(r.data), time
        });
      }

      if (path === "/depth-batch") {
        const raw = u.searchParams.get("symbols") || "BTCUSDT,ETHUSDT";
        const symbols = [...new Set(raw.split(",").map(symbolOf))].slice(0, 5);
        const limit = Math.min(50, Math.max(5, Number(u.searchParams.get("limit")) || 20));
        const results = [];
        // Sequential requests reduce the risk of rate limiting.
        for (const symbol of symbols) {
          const r = await depth(symbol, limit);
          results.push(r.ok
            ? { symbol, ok: true, analysis: analyzeBook(r.data) }
            : { symbol, ok: false, status: r.status, error: r.data });
        }
        return out({
          ok: results.some(x => x.ok), requested: symbols.length,
          succeeded: results.filter(x => x.ok).length, results, time
        });
      }

      if (path === "/ticker-test") {
        const symbol = symbolOf(u.searchParams.get("symbol"));
        const candidates = [
          `ticker/24hr?${symbolQuery(symbol)}`,
          `ticker?${symbolQuery(symbol)}`,
          `ticker24hr?${symbolQuery(symbol)}`
        ];
        const attempts = [];
        for (const endpoint of candidates) {
          const r = await get(endpoint);
          attempts.push({ endpoint, status: r.status, ok: r.ok, result: r.data });
          if (r.ok) break;
        }
        return out({ ok: attempts.some(x => x.ok), symbol, attempts, time });
      }

      if (path === "/scanner-test") {
        const r = await get("exchangeInfo");
        if (!r.ok) return out({ ok: false, stage: "exchangeInfo", ...r, time }, 502);
        const markets = listOf(r.data).filter(isUsdt);
        return out({
          ok: true, stage: "market-universe",
          usdtCount: markets.length,
          message: "Market list retrieved. 24h volume ranking is unavailable until a valid ticker/trade-volume source is verified.",
          sample: markets.slice(0, 20).map(x => x.symbol),
          time
        });
      }

      if (path === "/trade-test") {
        const symbol = symbolOf(u.searchParams.get("symbol"));
        const r = await get(`trades?${symbolQuery(symbol)}&limit=5`);
        return out({ ok: r.ok, status: r.status, symbol, result: r.data, time }, r.ok ? 200 : 502);
      }

      return out({
        name: "Tabdeal Market Scanner",
        status: "read-only research build",
        tradingEnabled: false,
        endpoints: [
          "/ping",
          "/markets?page=1&limit=20",
          "/depth-test?symbol=BTCUSDT&limit=20",
          "/depth-analysis?symbol=BTCUSDT&limit=20",
          "/depth-batch?symbols=BTCUSDT,ETHUSDT",
          "/ticker-test?symbol=BTCUSDT",
          "/scanner-test",
          "/trade-test?symbol=BTCUSDT"
        ],
        time
      });
    } catch (e) {
      return out({
        ok: false,
        error: e?.name === "AbortError" ? "Tabdeal API request timed out" : e.message,
        time
      }, 502);
    }
  }
};
