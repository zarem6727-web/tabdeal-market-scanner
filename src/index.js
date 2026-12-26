const API = "https://api1.tabdeal.org/r/api/v1";

export default {
  async fetch(request) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/ping") {
        const response = await fetch(`${API}/ping`);

        return Response.json({
          ok: response.ok,
          status: response.status,
          result: await response.text(),
          time: new Date().toISOString()
        });
      }

      if (url.pathname === "/markets") {
        const page = Math.max(
          1,
          Number(url.searchParams.get("page")) || 1
        );

        const limit = Math.min(
          50,
          Math.max(1, Number(url.searchParams.get("limit")) || 20)
        );

        const response = await fetch(`${API}/exchangeInfo`);

        if (!response.ok) {
          throw new Error(`Tabdeal HTTP ${response.status}`);
        }

        const data = await response.json();

        const markets = Array.isArray(data)
          ? data
          : Array.isArray(data.symbols)
          ? data.symbols
          : Array.isArray(data.data)
          ? data.data
          : Array.isArray(data.data?.symbols)
          ? data.data.symbols
          : [];

        const usdtMarkets = markets.filter(item => {
          const symbol = String(item.symbol || "").toUpperCase();
          const quote = String(
            item.quoteAsset || item.quoteCurrency || ""
          ).toUpperCase();

          return quote === "USDT" ||
            symbol.endsWith("USDT") ||
            symbol.endsWith("_USDT");
        });

        const total = usdtMarkets.length;
        const totalPages = Math.ceil(total / limit);
        const start = (page - 1) * limit;

        const result = usdtMarkets
          .slice(start, start + limit)
          .map(item => ({
            symbol: item.symbol || "",
            baseAsset: item.baseAsset || "",
            quoteAsset: item.quoteAsset || item.quoteCurrency || "",
            status: item.status || ""
          }));

        return Response.json({
          ok: true,
          totalMarkets: markets.length,
          usdtCount: total,
          page,
          limit,
          totalPages,
          hasNext: page < totalPages,
          markets: result,
          time: new Date().toISOString()
        });
      }

      return Response.json({
        name: "Tabdeal Market Scanner",
        status: "running",
        endpoints: ["/ping", "/markets?page=1&limit=20"]
      });

    } catch (error) {
      return Response.json({
        ok: false,
        error: error.message,
        time: new Date().toISOString()
      }, { status: 502 });
    }
  }
};
