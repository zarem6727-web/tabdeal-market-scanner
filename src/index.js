const API = "https://api1.tabdeal.org/r/api/v1";
const HEADERS = { "content-type": "application/json; charset=utf-8" };

function reply(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: HEADERS });
}
function cleanSymbol(v) {
  const s = String(v || "BTCUSDT").trim().toUpperCase();
  if (!/^[A-Z0-9_]{3,30}$/.test(s)) throw new Error("Invalid symbol");
  return s;
}
function symbolParam(s) {
  return s.includes("_") ? `tabdealSymbol=${encodeURIComponent(s)}` : `symbol=${encodeURIComponent(s)}`;
}
async function get(path, ms = 12000) {
  const c = new AbortController(), timer = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(`${API}/${path}`, { headers: { accept: "application/json" }, signal: c.signal });
    const body = await r.text();
    let data; try { data = JSON.parse(body); } catch { data = body.slice(0, 2500); }
    return { ok: r.ok, status: r.status, data };
  } finally { clearTimeout(timer); }
}
function rows(d) {
  if (Array.isArray(d)) return d;
  return d?.symbols || d?.data?.symbols || d?.data || d?.tickers || [];
}
function usdt(m) {
  const s = String(m.symbol || "").toUpperCase();
  const q = String(m.quoteAsset || m.quoteCurrency || "").toUpperCase();
  return (q === "USDT" || s.endsWith("USDT") || s.endsWith("_USDT")) &&
    (!m.status || String(m.status).toUpperCase() === "TRADING");
}
const num = v => Number.isFinite(Number(v)) ? Number(v) : null;

export default {
  async fetch(request) {
    const u = new URL(request.url), path = u.pathname.replace(/\/+$/, "") || "/";
    const time = new Date().toISOString();
    try {
      if (request.method !== "GET") return reply({ ok: false, error: "GET only" }, 405);

      if (path === "/ping") {
        const r = await get("ping");
        return reply({ ...r, time });
      }

      if (path === "/markets") {
        const page = Math.max(1, Number(u.searchParams.get("page")) || 1);
        const limit = Math.min(50, Math.max(1, Number(u.searchParams.get("limit")) || 20));
        const r = await get("exchangeInfo");
        if (!r.ok) return reply({ ok: false, stage: "exchangeInfo", ...r, time }, 502);
        const all = rows(r.data), list = all.filter(usdt), start = (page - 1) * limit;
        return reply({
          ok: true, totalMarkets: all.length, usdtCount: list.length, page, limit,
          totalPages: Math.ceil(list.length / limit), hasNext: page * limit < list.length,
          markets: list.slice(start, start + limit).map(x => ({
            symbol: x.symbol || "", baseAsset: x.baseAsset || "",
            quoteAsset: x.quoteAsset || x.quoteCurrency || "USDT", status: x.status || ""
          })), time
        });
      }

      if (path === "/depth-test") {
        const symbol = cleanSymbol(u.searchParams.get("symbol"));
        const limit = Math.min(1000, Math.max(5, Number(u.searchParams.get("limit")) || 20));
        const endpoint = `depth?${symbolParam(symbol)}&limit=${limit}`;
        const r = await get(endpoint);
        return reply({ ok: r.ok, endpoint: "depth", symbol, limit, requestedPath: endpoint,
          status: r.status, result: r.data, time }, r.ok ? 200 : 502);
      }

      if (path === "/ticker-test") {
        const symbol = cleanSymbol(u.searchParams.get("symbol"));
        // The reviewed official SDK confirms depth/trades/exchangeInfo, but does
        // not expose a 24h ticker method. Probe candidate read-only routes.
        const candidates = [
          `ticker/24hr?${symbolParam(symbol)}`,
          `ticker?${symbolParam(symbol)}`,
          `ticker24hr?${symbolParam(symbol)}`
        ];
        const attempts = [];
        for (const endpoint of candidates) {
          const r = await get(endpoint);
          attempts.push({ endpoint, status: r.status, ok: r.ok, result: r.data });
          if (r.ok) break;
        }
        return reply({ ok: attempts.some(x => x.ok), symbol, attempts, time },
          attempts.some(x => x.ok) ? 200 : 502);
      }

      if (path === "/scanner-test") {
        const mr = await get("exchangeInfo");
        if (!mr.ok) return reply({ ok: false, stage: "exchangeInfo", ...mr, time }, 502);
        const markets = rows(mr.data).filter(usdt);
        const tr = await get("ticker/24hr");
        if (!tr.ok) return reply({
          ok: false, stage: "24h-ticker", marketCount: markets.length,
          tickerStatus: tr.status, tickerResult: tr.data,
          message: "USDT market list is available; bulk 24h ticker route is not yet verified.", time
        }, 502);
        const allowed = new Set(markets.map(x => String(x.symbol || "").toUpperCase()));
        const ranked = rows(tr.data).filter(x => allowed.has(String(x.symbol || "").toUpperCase()))
          .map(x => ({
            symbol: x.symbol, lastPrice: num(x.lastPrice ?? x.last),
            priceChangePercent: num(x.priceChangePercent), quoteVolume: num(x.quoteVolume),
            volume: num(x.volume), highPrice: num(x.highPrice), lowPrice: num(x.lowPrice),
            count: num(x.count)
          })).filter(x => x.quoteVolume !== null)
          .sort((a, b) => b.quoteVolume - a.quoteVolume).slice(0, 100);
        return reply({
          ok: ranked.length > 0, marketCount: markets.length, tickerRows: rows(tr.data).length,
          rankedCount: ranked.length,
          rankingBasis: "24h quoteVolume; validate its currency/unit before production use",
          top100: ranked, time
        }, ranked.length ? 200 : 502);
      }

      if (path === "/trade-test") {
        const symbol = cleanSymbol(u.searchParams.get("symbol"));
        const r = await get(`trades?${symbolParam(symbol)}&limit=5`);
        return reply({ ok: r.ok, status: r.status, symbol, result: r.data, time }, r.ok ? 200 : 502);
      }

      return reply({
        name: "Tabdeal Market Scanner", status: "read-only test build", tradingEnabled: false,
        endpoints: ["/ping", "/markets?page=1&limit=20",
          "/depth-test?symbol=BTCUSDT&limit=20", "/ticker-test?symbol=BTCUSDT",
          "/scanner-test", "/trade-test?symbol=BTCUSDT"], time
      });
    } catch (e) {
      return reply({ ok: false, error: e?.name === "AbortError" ?
        "Tabdeal API request timed out" : e.message, time }, 502);
    }
  }
};
