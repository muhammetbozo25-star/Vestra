
const MARKET_SOURCE = "https://api.gramhane.com/v1/prices.json";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "X-Content-Type-Options": "nosniff"
    }
  });

async function getMarketData() {
  const response = await fetch(MARKET_SOURCE, {
    headers: { Accept: "application/json", "User-Agent": "VESTRA/1.0" }
  });

  if (!response.ok) throw new Error("Gramhane yanıt vermedi: " + response.status);

  const data = await response.json();
  if (!data.meta || data.meta.status !== "success") {
    throw new Error("Piyasa verisi geçerli değil.");
  }

  return {
    app: "VESTRA",
    source: "Gramhane",
    sourceUrl: MARKET_SOURCE,
    fetchedAt: new Date().toISOString(),
    marketDate: data.meta.tarih,
    status: "online",
    currencies: {
      USD: data.kurlar?.USD || null,
      EUR: data.kurlar?.EUR || null,
      GBP: data.kurlar?.GBP || null,
      CHF: data.kurlar?.CHF || null
    },
    metals: {
      GOLD: data.kurlar?.ALTIN || null,
      ONS: data.kurlar?.ONS || null,
      SILVER: data.kurlar?.GUMUS || null
    },
    otherPrices: data.ziynet_ve_diger || {}
  };
}

async function getStock(symbol) {
  const clean = String(symbol || "").toUpperCase().trim();

  if (!/^[A-Z0-9]{3,12}$/.test(clean)) {
    throw new Error("Geçerli bir BIST hisse kodu girin.");
  }

  const yahooSymbol = clean.endsWith(".IS") ? clean : clean + ".IS";
  const endpoint =
    "https://query1.finance.yahoo.com/v8/finance/chart/" +
    encodeURIComponent(yahooSymbol) +
    "?range=1y&interval=1d";

  const response = await fetch(endpoint, {
    headers: {
      "Accept": "application/json",
      "User-Agent": "Mozilla/5.0 VESTRA/1.0"
    }
  });

  if (!response.ok) {
    throw new Error("Ücretsiz fiyat kaynağı şu anda yanıt vermiyor.");
  }

  const payload = await response.json();
  const result = payload.chart?.result?.[0];

  if (!result) {
    throw new Error("Bu hisse için fiyat verisi bulunamadı.");
  }

  const meta = result.meta || {};
  const quote = result.indicators?.quote?.[0] || {};
  const timestamps = result.timestamp || [];
  const closes = (quote.close || []).filter(Number.isFinite);
  const current = Number(meta.regularMarketPrice ?? closes.at(-1));
  const previous = Number(meta.chartPreviousClose ?? meta.previousClose);

  if (!Number.isFinite(current)) {
    throw new Error("Hisse fiyatı alınamadı.");
  }

  const change = Number.isFinite(previous) && previous !== 0
    ? ((current - previous) / previous) * 100
    : null;

  const history = timestamps.map((time, index) => ({
    date: new Date(time * 1000).toISOString().slice(0, 10),
    close: quote.close?.[index] ?? null
  })).filter(item => Number.isFinite(item.close));

  return {
    symbol: clean,
    yahooSymbol,
    name: meta.longName || meta.shortName || clean,
    currency: meta.currency || "TRY",
    price: current,
    previousClose: Number.isFinite(previous) ? previous : null,
    changePercent: change,
    marketTime: meta.regularMarketTime
      ? new Date(meta.regularMarketTime * 1000).toISOString()
      : null,
    exchange: meta.exchangeName || "BIST",
    source: "Yahoo Finance",
    sourceType: "Üçüncü taraf, gecikmeli olabilir",
    history
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (url.pathname === "/api/status") {
      return json({
        app: "VESTRA",
        version: "2.0.0",
        status: "online",
        databaseConnected: Boolean(env.DB),
        liveDataConnected: true,
        modules: {
          bist: "free_yahoo_finance",
          funds: "manual_entry",
          realEstate: "manual_entry_and_scenarios",
          currency: "gramhane",
          gold: "gramhane",
          silver: "gramhane"
        }
      });
    }

    if (url.pathname === "/api/market") {
      try {
        return json(await getMarketData());
      } catch (err) {
        return json({
          app: "VESTRA",
          status: "error",
          message: err.message
        }, 502);
      }
    }

    if (url.pathname === "/api/stock") {
      try {
        const symbol = url.searchParams.get("symbol");
        return json(await getStock(symbol));
      } catch (err) {
        return json({ error: err.message }, 502);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ error: "API endpoint bulunamadı." }, 404);
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);

    return new Response("VESTRA static assets binding is not configured.", {
      status: 500
    });
  }
};
