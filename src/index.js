const API = "https://api1.tabdeal.org/r/api/v1";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    try {
      // آزمایش ارتباط با تبدیل
      if (url.pathname === "/ping") {
        const response = await fetch(`${API}/ping`);

        return new Response(JSON.stringify({
          ok: response.ok,
          status: response.status,
          result: await response.text(),
          time: new Date().toISOString()
        }, null, 2), {
          headers: { "Content-Type": "application/json" }
        });
      }

      // دریافت اطلاعات بازارها
      if (url.pathname === "/markets") {
        const response = await fetch(`${API}/exchangeInfo`);

        if (!response.ok) {
          throw new Error(`Tabdeal HTTP ${response.status}`);
        }

        const data = await response.json();

        const markets = Array.isArray(data)
          ? data
          : data.symbols || data.data || [];

        const usdtMarkets = markets.filter(item => {
          const symbol = String(item.symbol || "").toUpperCase();
          const quote = String(
            item.quoteAsset || item.quoteCurrency || ""
          ).toUpperCase();

          return quote === "USDT" ||
            symbol.endsWith("USDT") ||
            symbol.endsWith("_USDT");
        });

        return new Response(JSON.stringify({
          ok: true,
          time: new Date().toISOString(),
          totalMarkets: markets.length,
          usdtCount: usdtMarkets.length,
          usdtMarkets: usdtMarkets,
          message: "Tabdeal market information received"
        }, null, 2), {
          headers: { "Content-Type": "application/json" }
        });
      }

      return Response.json({
        name: "Tabdeal Market Scanner",
        status: "running",
        tests: ["/ping", "/markets"]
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

