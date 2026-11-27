
const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });

const MARKET_SOURCE =
  "https://api.gramhane.com/v1/prices.json";

let marketCache = null;
let marketCacheAt = 0;

async function getMarketData() {
  const now = Date.now();

  // Veriyi 60 saniye hafızada tut.
  if (marketCache && now - marketCacheAt < 60000) {
    return {
      ...marketCache,
      cache: "cached"
    };
  }

  const response = await fetch(MARKET_SOURCE, {
    headers: {
      "Accept": "application/json",
      "User-Agent": "VESTRA/1.0"
    }
  });

  if (!response.ok) {
    throw new Error("Piyasa veri kaynağı yanıt vermedi: " + response.status);
  }

  const data = await response.json();

  if (!data.meta || data.meta.status !== "success") {
    throw new Error("Piyasa verisi geçerli değil.");
  }

  marketCache = {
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

  marketCacheAt = now;

  return {
    ...marketCache,
    cache: "fresh"
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/status") {
      return json({
        app: "VESTRA",
        version: "1.1.0",
        status: "online",
        liveDataConnected: true,
        message: "VESTRA API çalışıyor.",
        sources: {
          bist: "not_connected",
          funds: "not_connected",
          currency: "gramhane",
          gold: "gramhane",
          silver: "gramhane",
          realEstate: "not_connected"
        }
      });
    }

    if (url.pathname === "/api/market") {
      try {
        const data = await getMarketData();
        return json(data);
      } catch (error) {
        return json({
          app: "VESTRA",
          status: "error",
          message: error.message,
          source: "Gramhane"
        }, 502);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return json({
        error: "API endpoint bulunamadı."
      }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response(
      "VESTRA static assets binding is not configured.",
      { status: 500 }
    );
  }
};


